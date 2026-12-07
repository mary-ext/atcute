import { getPdsEndpoint, isAtprotoDid } from '@atcute/identity';
import {
	CompositeDidDocumentResolver,
	CompositeHandleResolver,
	type DidDocumentResolver,
	DohJsonHandleResolver,
	type HandleResolver,
	PlcDidDocumentResolver,
	WebDidDocumentResolver,
	WellKnownHandleResolver,
} from '@atcute/identity-resolver';
import { refineLexiconDoc } from '@atcute/lexicon-doc';
import {
	DohJsonLexiconAuthorityResolver,
	type LexiconAuthorityResolver,
	LexiconSchemaResolver,
} from '@atcute/lexicon-resolver';
import {
	type AtprotoDid,
	type Nsid,
	isHandle,
	isNsid,
	parseCanonicalResourceUri,
} from '@atcute/lexicons/syntax';

import type { AtprotoAuthoritySourceConfig, AtprotoSourceConfig } from '../config.ts';
import { type Diagnostic, formatErrorMessage } from '../diagnostics.ts';
import { matchesLexiconPattern } from '../utils/nsid-pattern.ts';

import type { PullSourceResult, PulledLexicon, SourceLocation } from './types.ts';

/** injectable network resolvers used by atproto pull operations */
export interface AtprotoPullResolvers {
	/** resolves an NSID to its authority DID via `_lexicon` DNS TXT */
	authorityResolver: LexiconAuthorityResolver;
	/** resolves a DID to its DID document */
	didDocumentResolver: DidDocumentResolver;
	/** fetches and verifies a lexicon schema record from the authority's PDS */
	schemaResolver: Pick<LexiconSchemaResolver, 'resolve'>;
	/** resolves an authority handle to a DID */
	handleResolver: HandleResolver;
	/** lists published lexicon NSIDs for an authority DID */
	listAuthorityLexicons: (authority: AtprotoDid) => Promise<Nsid[]>;
}

const DEFAULT_DOH_URL = 'https://cloudflare-dns.com/dns-query';

const defaultListAuthorityLexicons = async (
	authority: AtprotoDid,
	didResolver: DidDocumentResolver,
): Promise<Nsid[]> => {
	const didDocument = await didResolver.resolve(authority);
	const pdsEndpoint = getPdsEndpoint(didDocument);

	if (!pdsEndpoint) {
		throw new Error(`no pds service in did document; did=${authority}`);
	}

	const nsids: Nsid[] = [];
	let cursor: string | undefined;

	do {
		const url = new URL('/xrpc/com.atproto.repo.listRecords', pdsEndpoint);
		url.searchParams.set('repo', authority);
		url.searchParams.set('collection', 'com.atproto.lexicon.schema');
		url.searchParams.set('limit', '100');
		if (cursor) {
			url.searchParams.set('cursor', cursor);
		}

		const response = await fetch(url.href, {
			headers: { accept: 'application/json' },
		});

		if (!response.ok) {
			throw new Error(`http ${response.status} when listing records`);
		}

		const data: {
			records: Array<{ uri: string; value: unknown }>;
			cursor?: string;
		} = await response.json();

		for (const record of data.records) {
			let nsid: string;
			try {
				nsid = parseCanonicalResourceUri(record.uri).rkey;
			} catch {
				continue;
			}

			if (!isNsid(nsid)) {
				continue;
			}

			nsids.push(nsid);
		}

		cursor = data.cursor;
	} while (cursor);

	return nsids;
};

/**
 * constructs the default set of AT Protocol network resolvers for pulling lexicons
 *
 * @returns complete resolver bundle
 */
export const createAtprotoPullResolvers = (): AtprotoPullResolvers => {
	const authorityResolver = new DohJsonLexiconAuthorityResolver({
		dohUrl: DEFAULT_DOH_URL,
	});

	const didDocumentResolver = new CompositeDidDocumentResolver({
		methods: {
			plc: new PlcDidDocumentResolver(),
			web: new WebDidDocumentResolver(),
		},
	});

	const schemaResolver = new LexiconSchemaResolver({
		didDocumentResolver,
	});

	const handleResolver = new CompositeHandleResolver({
		strategy: 'race',
		methods: {
			http: new WellKnownHandleResolver(),
			dns: new DohJsonHandleResolver({
				dohUrl: DEFAULT_DOH_URL,
			}),
		},
	});

	return {
		authorityResolver,
		didDocumentResolver,
		schemaResolver,
		handleResolver,
		listAuthorityLexicons: (authority: AtprotoDid) =>
			defaultListAuthorityLexicons(authority, didDocumentResolver),
	};
};

/**
 * resolves an authority source's handle/DID and discovers its published NSIDs filtered by `source.pattern`
 *
 * @param source authority-mode atproto source configuration
 * @param resolvers network resolvers
 * @returns resolved authority DID, discovered NSIDs, and any diagnostics
 */
export const discoverAtprotoAuthority = async (
	source: AtprotoAuthoritySourceConfig,
	resolvers: AtprotoPullResolvers,
): Promise<{ authorityDid?: AtprotoDid; nsids: Nsid[]; diagnostics: Diagnostic[] }> => {
	const diagnostics: Diagnostic[] = [];
	const handle = isHandle(source.authority) ? source.authority : null;

	let authorityDid: AtprotoDid;
	try {
		if (isAtprotoDid(source.authority)) {
			authorityDid = source.authority;
		} else if (handle) {
			authorityDid = await resolvers.handleResolver.resolve(handle);
		} else {
			diagnostics.push({
				severity: 'error',
				code: 'pull_authority_error',
				message: `invalid authority "${source.authority}": must be a valid DID or handle`,
			});
			return { nsids: [], diagnostics };
		}
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'pull_authority_error',
			message: `failed to resolve authority "${source.authority}": ${formatErrorMessage(err)}`,
		});
		return { nsids: [], diagnostics };
	}

	let nsids: Nsid[];
	try {
		nsids = await resolvers.listAuthorityLexicons(authorityDid);
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'pull_discovery_error',
			message: `failed to discover lexicons for "${source.authority}": ${formatErrorMessage(err)}`,
		});
		return { authorityDid, nsids: [], diagnostics };
	}

	if (source.pattern) {
		nsids = nsids.filter((nsid) => source.pattern!.some((pattern) => matchesLexiconPattern(nsid, pattern)));
	}

	if (nsids.length === 0) {
		diagnostics.push({
			severity: 'warning',
			code: 'pull_no_lexicons',
			message: `no lexicons found for authority "${source.authority}"`,
		});
	}

	return { authorityDid, nsids, diagnostics };
};

/**
 * fetches, cryptographically verifies, and lints a single lexicon NSID from the AT Protocol network
 *
 * @param nsid lexicon NSID to fetch
 * @param resolvers network resolvers
 * @param options optional expected authority DID and source description
 * @returns pulled lexicon entry (when valid) and collected diagnostics
 */
export const fetchAtprotoNsid = async (
	nsid: Nsid,
	resolvers: AtprotoPullResolvers,
	options: { expectedAuthority?: AtprotoDid; sourceDescription?: string; referencedBy?: string } = {},
): Promise<{ pulled?: PulledLexicon; diagnostics: Diagnostic[] }> => {
	const diagnostics: Diagnostic[] = [];
	const refContext = options.referencedBy !== undefined ? ` (referenced by ${options.referencedBy})` : '';

	try {
		const resolvedAuthority = await resolvers.authorityResolver.resolve(nsid);

		if (options.expectedAuthority && resolvedAuthority !== options.expectedAuthority) {
			diagnostics.push({
				severity: 'error',
				code: 'pull_authority_mismatch',
				message: `NSID "${nsid}" resolves to authority ${resolvedAuthority}, expected ${options.expectedAuthority}${refContext}`,
				location: { nsid },
			});
			return { diagnostics };
		}

		const resolved = await resolvers.schemaResolver.resolve(resolvedAuthority, nsid);

		const issues = refineLexiconDoc(resolved.schema, true);
		if (issues.length > 0) {
			for (const issue of issues) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_lint_error',
					message: `${issue.message}${refContext}`,
					location: {
						nsid,
						...(issue.path.length > 0 ? { path: issue.path.join('.') } : undefined),
					},
				});
			}
			return { diagnostics };
		}

		const location: SourceLocation = {
			absolutePath: `<atproto:${nsid}>`,
			relativePath: `${nsid}.json`,
			sourceDescription: options.sourceDescription ?? `atproto (${resolvedAuthority})`,
		};

		return {
			pulled: {
				nsid,
				doc: resolved.schema,
				location,
				uri: resolved.uri,
				authority: resolvedAuthority,
				recordCid: resolved.cid,
			},
			diagnostics,
		};
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: options.referencedBy !== undefined ? 'pull_transitive_ref_error' : 'pull_atproto_error',
			message: `failed to fetch "${nsid}"${refContext}: ${formatErrorMessage(err)}`,
			location: { nsid },
		});
		return { diagnostics };
	}
};

/**
 * pulls all lexicon documents described by an atproto source configuration
 *
 * @param source atproto source configuration
 * @param resolvers optional custom network resolvers
 * @returns pulled lexicons and collected diagnostics
 */
export const pullAtprotoSource = async (
	source: AtprotoSourceConfig,
	resolvers: AtprotoPullResolvers = createAtprotoPullResolvers(),
): Promise<PullSourceResult> => {
	const pulled = new Map<Nsid, PulledLexicon>();
	const diagnostics: Diagnostic[] = [];

	let nsids: Nsid[];
	let expectedAuthority: AtprotoDid | undefined;
	let sourceDesc: string;

	if (source.mode === 'nsids') {
		nsids = source.nsids;
		sourceDesc = `atproto (${nsids.length} nsids)`;
	} else {
		const discovered = await discoverAtprotoAuthority(source, resolvers);
		diagnostics.push(...discovered.diagnostics);
		if (discovered.authorityDid === undefined) {
			return { pulled, diagnostics };
		}
		expectedAuthority = discovered.authorityDid;
		nsids = discovered.nsids;
		sourceDesc = `atproto (authority: ${expectedAuthority})`;
	}

	for (const nsid of nsids) {
		const fetched = await fetchAtprotoNsid(nsid, resolvers, {
			expectedAuthority,
			sourceDescription: sourceDesc,
		});
		diagnostics.push(...fetched.diagnostics);
		if (fetched.pulled !== undefined) {
			pulled.set(nsid, fetched.pulled);
		}
	}

	return { pulled, diagnostics };
};
