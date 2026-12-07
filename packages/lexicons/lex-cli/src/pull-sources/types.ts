import type { LexiconDoc } from '@atcute/lexicon-doc';
import type { AtprotoDid, Nsid } from '@atcute/lexicons/syntax';

import type { Diagnostic } from '../diagnostics.ts';

/** source location metadata for a pulled lexicon document */
export interface SourceLocation {
	/** absolute filesystem path or virtual URI */
	absolutePath: string;
	/** path relative to the source root */
	relativePath: string;
	/** human-readable description of the upstream source */
	sourceDescription: string;
}

/** lexicon document fetched from an upstream source */
export interface PulledLexicon {
	/** lexicon NSID */
	nsid: Nsid;
	/** parsed and validated lexicon document */
	doc: LexiconDoc;
	/** source location metadata */
	location: SourceLocation;
	/** verified AT-URI when fetched from an atproto source */
	uri?: string;
	/** verified authority DID when fetched from an atproto source */
	authority?: AtprotoDid;
	/** verified PDS record CID when fetched from an atproto source */
	recordCid?: string;
}

/** result returned by a pull source implementation */
export interface PullSourceResult {
	/** pulled lexicon documents keyed by NSID */
	pulled: Map<Nsid, PulledLexicon>;
	/** resolved git commit SHA when pulled from a git source */
	rev?: string;
	/** diagnostics collected while pulling from this source */
	diagnostics: Diagnostic[];
}
