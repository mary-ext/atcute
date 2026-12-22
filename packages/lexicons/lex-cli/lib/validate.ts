import { type LexUserType, findExternalReferences, parseLexiconRef } from '@atcute/lexicon-doc';
import type { Nsid } from '@atcute/lexicons/syntax';

import type { ImportMapping } from './codegen.ts';
import type { Diagnostic } from './diagnostics.ts';
import { isExternallyMapped } from './imports.ts';
import type { LoadedLexicon } from './lexicon-loader.ts';

/** options for cross-document reference validation */
export interface ValidateCrossReferencesOptions {
	/** definition types to skip when collecting references (e.g. `['permission-set', 'space']` for codegen) */
	skipDefTypes?: readonly LexUserType['type'][];
}

/** result of validating cross-document lexicon references */
export interface CrossReferenceValidationResult {
	/** total number of external references inspected */
	checkedRefsCount: number;
	/** diagnostics for any unresolved NSIDs or missing definition IDs */
	diagnostics: Diagnostic[];
}

/**
 * validates all cross-document references across the loaded lexicon set, consulting external import mappings
 * for NSIDs provided by packages
 *
 * @param documents map of all loaded lexicon documents indexed by NSID
 * @param externalMappings resolved external TS import mappings
 * @param options optional filtering options
 * @returns count of checked references and any unresolved reference diagnostics
 */
export const validateCrossReferences = (
	documents: ReadonlyMap<Nsid, LoadedLexicon>,
	externalMappings: readonly ImportMapping[],
	options: ValidateCrossReferencesOptions = {},
): CrossReferenceValidationResult => {
	const diagnostics: Diagnostic[] = [];
	const skipSet = options.skipDefTypes ? new Set(options.skipDefTypes) : undefined;
	let checkedRefsCount = 0;

	const sortedDocs = [...documents.values()].toSorted((a, b) => {
		if (a.nsid < b.nsid) {
			return -1;
		}
		if (a.nsid > b.nsid) {
			return 1;
		}
		return 0;
	});

	for (const loaded of sortedDocs) {
		let externalRefs: string[];
		if (skipSet !== undefined && skipSet.size > 0) {
			const collected = new Set<string>();
			for (const defId in loaded.doc.defs) {
				const def = loaded.doc.defs[defId]!;
				if (skipSet.has(def.type)) {
					continue;
				}
				for (const ref of findExternalReferences(loaded.doc, defId)) {
					collected.add(ref);
				}
			}
			externalRefs = [...collected].toSorted();
		} else {
			externalRefs = [...findExternalReferences(loaded.doc)].toSorted();
		}

		for (const ref of externalRefs) {
			checkedRefsCount++;

			let parsed: { nsid: Nsid; defId: string };
			try {
				parsed = parseLexiconRef(ref);
			} catch {
				// `findExternalReferences` filters valid refs; skip defensively if anything unexpected slips through
				continue;
			}

			const target = documents.get(parsed.nsid);
			if (target !== undefined) {
				if (!Object.hasOwn(target.doc.defs, parsed.defId)) {
					diagnostics.push({
						severity: 'error',
						code: 'unresolved_def',
						message: `unresolved definition "${ref}" ("${parsed.defId}" not found in ${parsed.nsid})`,
						location: { file: loaded.filename, nsid: loaded.nsid },
					});
				}
				continue;
			}

			if (isExternallyMapped(parsed.nsid, externalMappings)) {
				continue;
			}

			diagnostics.push({
				severity: 'error',
				code: 'unresolved_ref',
				message: `unresolved reference "${ref}"`,
				hint: `add "${parsed.nsid}" to dependencies, lexicons, or generate.imports/mappings`,
				location: { file: loaded.filename, nsid: loaded.nsid },
			});
		}
	}

	return { checkedRefsCount, diagnostics };
};
