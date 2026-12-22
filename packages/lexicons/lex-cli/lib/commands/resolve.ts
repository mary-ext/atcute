import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { LexiconDoc } from '@atcute/lexicon-doc';
import type { LexiconAuthorityResolver, LexiconSchemaResolver } from '@atcute/lexicon-resolver';
import { type AtprotoDid, type Nsid, isNsid } from '@atcute/lexicons/syntax';

import {
	type CommandOutcome,
	type Diagnostic,
	EXIT_ERROR,
	EXIT_OK,
	formatErrorMessage,
} from '../diagnostics.ts';

/** name of each step in AT Protocol lexicon resolution */
export type ResolveHopName = 'dns' | 'did' | 'pds' | 'proof' | 'schema' | 'lint';

/** status of an individual resolution hop */
export interface ResolveHop {
	/** hop identifier */
	hop: ResolveHopName;
	/** whether this hop succeeded or failed */
	status: 'ok' | 'error';
	/** concise human-readable detail for this hop */
	detail?: string;
}

/** options for resolving an NSID over the AT Protocol network */
export interface ResolveOptions {
	/** NSID to resolve */
	nsid: string;
	/** optional DoH endpoint URL when using the default authority resolver */
	dohUrl?: string;
	/** optional custom lexicon authority resolver */
	authorityResolver?: LexiconAuthorityResolver;
	/** optional custom DID document resolver */
	didDocumentResolver?: DidDocumentResolver;
	/** optional custom lexicon schema resolver */
	schemaResolver?: Pick<LexiconSchemaResolver, 'resolve'>;
}

/** structured resolution report returned by `runResolve` */
export interface ResolveResult {
	/** resolved NSID */
	nsid: Nsid;
	/** DNS TXT lookup domain (`_lexicon.<reversed authority>`) */
	lookupDomain: string;
	/** resolved authority DID, once DNS succeeds */
	authority?: AtprotoDid;
	/** resolved PDS service endpoint, once DID resolution succeeds */
	pds?: string;
	/** canonical AT-URI of the schema record, once PDS fetch succeeds */
	uri?: string;
	/** verified record CID, once proof verification succeeds */
	cid?: string;
	/** parsed lexicon document, once schema validation succeeds */
	schema?: LexiconDoc;
	/** ordered hop-by-hop trace */
	hops: ResolveHop[];
}

const DEFAULT_DOH_URL = 'https://cloudflare-dns.com/dns-query';

const extractCauseMessage = (err: Error): string => {
	if (err.cause instanceof Error) {
		return err.cause.message;
	}
	if (typeof err.cause === 'string') {
		return err.cause;
	}
	return err.message;
};

/**
 * resolves a lexicon NSID step by step (DNS -> DID -> PDS -> CAR/MST proof -> schema parse -> lint) and
 * reports each hop and any failure diagnostics
 *
 * @param options resolution options and optional resolver overrides
 * @returns structured outcome with hop-by-hop trace and resolved schema when successful
 */
export const runResolve = async (options: ResolveOptions): Promise<CommandOutcome<ResolveResult>> => {
	const diagnostics: Diagnostic[] = [];

	if (!isNsid(options.nsid)) {
		diagnostics.push({
			severity: 'error',
			code: 'resolve_invalid_nsid',
			message: `invalid NSID: "${options.nsid}"`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const nsid: Nsid = options.nsid;

	const [identity, identityResolver, lexiconDocMod, lexiconResolver, v, valibotUtils] = await Promise.all([
		import('@atcute/identity'),
		import('@atcute/identity-resolver'),
		import('@atcute/lexicon-doc'),
		import('@atcute/lexicon-resolver'),
		import('valibot'),
		import('../utils/valibot.ts'),
	]);

	const lookupDomain = `_lexicon.${lexiconResolver.nsidToLookupDomain(nsid)}`;
	const hops: ResolveHop[] = [];
	const result: ResolveResult = {
		nsid,
		lookupDomain,
		hops,
	};

	const authorityResolver =
		options.authorityResolver ??
		new lexiconResolver.DohJsonLexiconAuthorityResolver({
			dohUrl: options.dohUrl ?? DEFAULT_DOH_URL,
		});

	const didDocumentResolver =
		options.didDocumentResolver ??
		new identityResolver.CompositeDidDocumentResolver({
			methods: {
				plc: new identityResolver.PlcDidDocumentResolver(),
				web: new identityResolver.WebDidDocumentResolver(),
			},
		});

	// #region hop 1: DNS authority lookup
	let authority: AtprotoDid;
	try {
		authority = await authorityResolver.resolve(nsid);
		result.authority = authority;
		hops.push({ hop: 'dns', status: 'ok', detail: `${lookupDomain} -> ${authority}` });
	} catch (err) {
		let message: string;
		let hint: string | undefined;

		if (err instanceof lexiconResolver.AuthorityNotFoundError) {
			message = `no lexicon authority TXT record found at ${lookupDomain}`;
			hint = `publish a TXT record: ${lookupDomain} TXT "did=<authority-did>"`;
		} else if (err instanceof lexiconResolver.AmbiguousAuthorityError) {
			message = `multiple did= TXT records found at ${lookupDomain}`;
			hint = `ensure exactly one "did=..." TXT record exists at ${lookupDomain}`;
		} else if (err instanceof lexiconResolver.InvalidResolvedAuthorityError) {
			message = `invalid DID "${err.did}" in TXT record at ${lookupDomain}`;
			hint = `TXT value must be a valid did:plc or did:web prefixed with "did="`;
		} else if (err instanceof lexiconResolver.FailedAuthorityResolutionError) {
			message = `DNS lookup failed for ${lookupDomain}: ${extractCauseMessage(err)}`;
		} else {
			message = `DNS lookup failed for ${lookupDomain}: ${formatErrorMessage(err)}`;
		}

		hops.push({ hop: 'dns', status: 'error', detail: message });
		diagnostics.push({
			severity: 'error',
			code: 'resolve_dns_error',
			message,
			...(hint !== undefined ? { hint } : undefined),
			location: { nsid },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}
	// #endregion

	// #region hop 2: DID document and PDS endpoint
	let didDocument: Awaited<ReturnType<DidDocumentResolver['resolve']>>;
	try {
		didDocument = await didDocumentResolver.resolve(authority);
	} catch (err) {
		const message = `failed to resolve DID document for ${authority}: ${formatErrorMessage(err)}`;
		hops.push({ hop: 'did', status: 'error', detail: message });
		diagnostics.push({
			severity: 'error',
			code: 'resolve_did_error',
			message,
			location: { nsid },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}

	const pdsEndpoint = identity.getPdsEndpoint(didDocument);
	if (pdsEndpoint === undefined) {
		const message = `DID document for ${authority} does not declare a PDS service endpoint`;
		hops.push({ hop: 'did', status: 'error', detail: message });
		diagnostics.push({
			severity: 'error',
			code: 'resolve_did_error',
			message,
			location: { nsid },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}

	result.pds = pdsEndpoint;
	hops.push({ hop: 'did', status: 'ok', detail: `${authority} -> ${pdsEndpoint}` });
	// #endregion

	// #region hops 3-5: PDS sync.getRecord, CAR/MST proof, and schema validation
	const cachedDidResolver: DidDocumentResolver = {
		async resolve(did, opts) {
			if (did === authority) {
				return didDocument;
			}
			return didDocumentResolver.resolve(did, opts);
		},
	};

	const schemaResolver =
		options.schemaResolver ??
		new lexiconResolver.LexiconSchemaResolver({
			didDocumentResolver: cachedDidResolver,
		});

	let resolved: Awaited<ReturnType<LexiconSchemaResolver['resolve']>>;
	try {
		resolved = await schemaResolver.resolve(authority, nsid);
		result.uri = resolved.uri;
		result.cid = resolved.cid;
		result.schema = resolved.schema;

		hops.push({ hop: 'pds', status: 'ok', detail: resolved.uri });
		hops.push({ hop: 'proof', status: 'ok', detail: `verified cid ${resolved.cid}` });
		hops.push({ hop: 'schema', status: 'ok', detail: `lexicon v${resolved.schema.lexicon}` });
	} catch (err) {
		if (err instanceof lexiconResolver.FailedLexiconResolutionError) {
			const detail = extractCauseMessage(err);
			const message = `failed to fetch schema record from ${pdsEndpoint}: ${detail}`;
			hops.push({ hop: 'pds', status: 'error', detail: message });
			diagnostics.push({
				severity: 'error',
				code: 'resolve_pds_error',
				message,
				location: { nsid },
			});
			return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
		}

		if (err instanceof lexiconResolver.InvalidLexiconProofError) {
			const detail = extractCauseMessage(err);
			const message = `record proof verification failed: ${detail}`;
			hops.push({ hop: 'pds', status: 'ok', detail: pdsEndpoint });
			hops.push({ hop: 'proof', status: 'error', detail: message });
			diagnostics.push({
				severity: 'error',
				code: 'resolve_proof_error',
				message,
				location: { nsid },
			});
			return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
		}

		if (err instanceof lexiconResolver.InvalidLexiconSchemaError) {
			hops.push({ hop: 'pds', status: 'ok', detail: pdsEndpoint });
			hops.push({ hop: 'proof', status: 'ok' });

			if (err.cause instanceof v.ValiError) {
				const issueDiags = valibotUtils.valibotIssuesToDiagnostics(err.cause.issues, {
					code: 'resolve_schema_error',
					prefix: `invalid lexicon schema`,
					nsid,
				});
				hops.push({
					hop: 'schema',
					status: 'error',
					detail: `${issueDiags.length} schema validation issue(s)`,
				});
				diagnostics.push(...issueDiags);
			} else {
				const detail = extractCauseMessage(err);
				const message = `invalid lexicon schema record: ${detail}`;
				hops.push({ hop: 'schema', status: 'error', detail: message });
				diagnostics.push({
					severity: 'error',
					code: 'resolve_schema_error',
					message,
					location: { nsid },
				});
			}

			return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
		}

		const message = `unexpected resolution error: ${formatErrorMessage(err)}`;
		hops.push({ hop: 'pds', status: 'error', detail: message });
		diagnostics.push({
			severity: 'error',
			code: 'resolve_pds_error',
			message,
			location: { nsid },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}
	// #endregion

	// #region hop 6: lexicon lint refinements
	const lintIssues = lexiconDocMod.refineLexiconDoc(resolved.schema, true);
	if (lintIssues.length > 0) {
		hops.push({ hop: 'lint', status: 'error', detail: `${lintIssues.length} lint issue(s)` });
		for (const issue of lintIssues) {
			diagnostics.push({
				severity: 'error',
				code: 'resolve_lint_error',
				message: issue.message,
				location: {
					nsid,
					...(issue.path.length > 0 ? { path: issue.path.join('.') } : undefined),
				},
			});
		}
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}

	hops.push({ hop: 'lint', status: 'ok' });
	// #endregion

	return {
		ok: true,
		exitCode: EXIT_OK,
		diagnostics,
		result,
	};
};
