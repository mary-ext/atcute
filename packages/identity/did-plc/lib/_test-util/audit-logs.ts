import * as v from 'valibot';

import * as defs from '../typedefs.ts';
import type * as t from '../types.ts';

// @ts-expect-error -- provided by vite. the package has to stay free of node types
const files: Record<string, unknown> = import.meta.glob('../../fixtures/audit-log/*/*.json', {
	import: 'default',
	eager: true,
});

/** names of the valid audit logs */
export const VALID_LOGS = Object.keys(files).flatMap((file) => /\/valid\/(.+)\.json$/.exec(file)?.[1] ?? []);

/** names of the invalid audit logs */
export const INVALID_LOGS = Object.keys(files).flatMap(
	(file) => /\/invalid\/(.+)\.json$/.exec(file)?.[1] ?? [],
);

/**
 * parses an audit log from the interop fixtures.
 *
 * @param name file name without its extension
 * @returns fresh copy of the audit log
 */
export const getAuditLog = (name: string): t.IndexedEntryLog => {
	const raw =
		files[`../../fixtures/audit-log/valid/${name}.json`] ??
		files[`../../fixtures/audit-log/invalid/${name}.json`];

	return v.parse(defs.indexedEntryLog, structuredClone(raw));
};
