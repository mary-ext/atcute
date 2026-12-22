import type { LexDefinableField, LexiconDoc } from '@atcute/lexicon-doc';
import type { AtprotoDid, Nsid } from '@atcute/lexicons/syntax';

import type { AtprotoPullResolvers } from '../pull-sources/atproto.ts';

/** account publishing lexicons, unless specified otherwise */
export const AUTHORITY: AtprotoDid = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

/**
 * creates a document with an object as its main definition.
 *
 * @param id NSID of the document
 * @param properties fields of the object
 * @returns lexicon document
 */
export const makeDoc = (
	id: Nsid,
	properties: Record<string, LexDefinableField> = { text: { type: 'string' } },
): LexiconDoc => ({
	lexicon: 1,
	id,
	defs: { main: { type: 'object', properties } },
});

/** lexicons published on atproto */
export interface PublishedLexicon {
	doc: LexiconDoc;
	recordCid: string;
	authority?: AtprotoDid;
}

/**
 * creates resolvers for a fixed set of published lexicons, which are looked up on every call.
 *
 * @param published lexicons by NSID
 * @param options NSIDs which can't be resolved, and a list to record lookups in
 * @returns resolvers to use in place of ones that access the network
 */
export const createResolvers = (
	published: ReadonlyMap<Nsid, PublishedLexicon>,
	{ failing = [], calls }: { failing?: Nsid[]; calls?: Nsid[] } = {},
): AtprotoPullResolvers => {
	const get = (nsid: Nsid): PublishedLexicon => {
		const entry = published.get(nsid);
		if (entry === undefined || failing.includes(nsid)) {
			throw new Error(`can't resolve ${nsid}`);
		}

		return entry;
	};

	return {
		authorityResolver: {
			async resolve(nsid) {
				calls?.push(nsid);
				return get(nsid).authority ?? AUTHORITY;
			},
		},
		didDocumentResolver: {
			async resolve(did) {
				return { id: did };
			},
		},
		handleResolver: {
			async resolve() {
				return AUTHORITY;
			},
		},
		async listAuthorityLexicons(authority) {
			return [...published.keys()].filter((nsid) => {
				return (published.get(nsid)!.authority ?? AUTHORITY) === authority;
			});
		},
		schemaResolver: {
			async resolve(authority, nsid) {
				const { doc, recordCid } = get(nsid);
				// records have a `$type`, which isn't part of the lexicon
				const schema: LexiconDoc & { $type: string } = { ...doc, $type: 'com.atproto.lexicon.schema' };

				return {
					uri: `at://${authority}/com.atproto.lexicon.schema/${nsid}`,
					cid: recordCid,
					rawSchema: schema,
					schema,
				};
			},
		},
	};
};
