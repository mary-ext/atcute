import { getPdsEndpoint, isAtprotoDid } from '@atcute/identity';
import {
	CompositeDidDocumentResolver,
	CompositeHandleResolver,
	type DidDocumentResolver,
	DohJsonHandleResolver,
	PlcDidDocumentResolver,
	WebDidDocumentResolver,
	WellKnownHandleResolver,
} from '@atcute/identity-resolver';
import { refineLexiconDoc } from '@atcute/lexicon-doc';
import { DohJsonLexiconAuthorityResolver, LexiconSchemaResolver } from '@atcute/lexicon-resolver';
import {
	type AtprotoDid,
	type Nsid,
	isHandle,
	isNsid,
	parseCanonicalResourceUri,
} from '@atcute/lexicons/syntax';

import type { AtprotoSourceConfig } from '../config.ts';
import { type Diagnostic, formatErrorMessage } from '../diagnostics.ts';
import { matchesLexiconPattern } from '../utils/nsid-pattern.ts';

import type { PullSourceResult, PulledLexicon, SourceLocation } from './types.ts';

const discoverLexiconsForAuthority = async (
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
 * pulls lexicon documents from AT Protocol network resolution
 *
 * @param source atproto source configuration
 * @returns pulled lexicons and collected diagnostics
 */
export const pullAtprotoSource = async (source: AtprotoSourceConfig): Promise<PullSourceResult> => {
	const pulled = new Map<Nsid, PulledLexicon>();
	const diagnostics: Diagnostic[] = [];

	const authorityResolver = new DohJsonLexiconAuthorityResolver({
		dohUrl: 'https://cloudflare-dns.com/dns-query',
	});

	const didResolver = new CompositeDidDocumentResolver({
		methods: {
			plc: new PlcDidDocumentResolver(),
			web: new WebDidDocumentResolver(),
		},
	});

	const schemaResolver = new LexiconSchemaResolver({
		didDocumentResolver: didResolver,
	});

	const handleResolver = new CompositeHandleResolver({
		strategy: 'race',
		methods: {
			http: new WellKnownHandleResolver(),
			dns: new DohJsonHandleResolver({
				dohUrl: 'https://cloudflare-dns.com/dns-query',
			}),
		},
	});

	let nsids: Nsid[];
	let authorityDid: AtprotoDid | null = null;
	let sourceDesc: string;

	if (source.mode === 'nsids') {
		nsids = source.nsids;
		sourceDesc = `atproto (${nsids.length} nsids)`;
	} else {
		const handle = isHandle(source.authority) ? source.authority : null;

		try {
			if (isAtprotoDid(source.authority)) {
				authorityDid = source.authority;
			} else if (handle) {
				authorityDid = await handleResolver.resolve(handle);
			} else {
				diagnostics.push({
					severity: 'error',
					code: 'pull_authority_error',
					message: `invalid authority "${source.authority}": must be a valid DID or handle`,
				});
				return { pulled, diagnostics };
			}
		} catch (err) {
			diagnostics.push({
				severity: 'error',
				code: 'pull_authority_error',
				message: `failed to resolve authority "${source.authority}": ${formatErrorMessage(err)}`,
			});
			return { pulled, diagnostics };
		}

		sourceDesc = `atproto (authority: ${authorityDid})`;

		try {
			nsids = await discoverLexiconsForAuthority(authorityDid, didResolver);
		} catch (err) {
			diagnostics.push({
				severity: 'error',
				code: 'pull_discovery_error',
				message: `failed to discover lexicons for "${source.authority}": ${formatErrorMessage(err)}`,
			});
			return { pulled, diagnostics };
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
	}

	for (const nsid of nsids) {
		try {
			const resolvedAuthority = await authorityResolver.resolve(nsid);

			if (authorityDid && resolvedAuthority !== authorityDid) {
				diagnostics.push({
					severity: 'error',
					code: 'pull_authority_mismatch',
					message: `NSID "${nsid}" resolves to authority ${resolvedAuthority}, expected ${authorityDid}`,
					location: { nsid },
				});
				continue;
			}

			const resolved = await schemaResolver.resolve(resolvedAuthority, nsid);

			const issues = refineLexiconDoc(resolved.schema, true);
			if (issues.length > 0) {
				for (const issue of issues) {
					diagnostics.push({
						severity: 'error',
						code: 'lexicon_lint_error',
						message: issue.message,
						location: {
							nsid,
							...(issue.path.length > 0 ? { path: issue.path.join('.') } : undefined),
						},
					});
				}
				continue;
			}

			const location: SourceLocation = {
				absolutePath: `<atproto:${nsid}>`,
				relativePath: `${nsid}.json`,
				sourceDescription: sourceDesc,
			};

			pulled.set(nsid, {
				nsid,
				doc: resolved.schema,
				location,
				uri: resolved.uri,
				authority: resolvedAuthority,
				recordCid: resolved.cid,
			});
		} catch (err) {
			diagnostics.push({
				severity: 'error',
				code: 'pull_atproto_error',
				message: `failed to fetch "${nsid}": ${formatErrorMessage(err)}`,
				location: { nsid },
			});
		}
	}

	return { pulled, diagnostics };
};
