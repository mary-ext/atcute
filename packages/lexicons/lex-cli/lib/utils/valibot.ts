import * as v from 'valibot';

import type { Diagnostic, DiagnosticLocation } from '../diagnostics.ts';

/**
 * converts valibot validation issues into structured error diagnostics
 *
 * @param issues valibot issues produced by `v.safeParse`
 * @param options shared metadata attached to each generated diagnostic
 * @returns array of error diagnostics
 */
export const valibotIssuesToDiagnostics = (
	issues: readonly v.BaseIssue<unknown>[],
	options: {
		code: string;
		prefix?: string;
		file?: string;
		nsid?: string;
	},
): Diagnostic[] => {
	return issues.map((issue) => {
		const dotPath = v.getDotPath(issue);
		const message = options.prefix ? `${options.prefix}: ${issue.message}` : issue.message;

		const location: DiagnosticLocation = {};
		if (options.file !== undefined) {
			location.file = options.file;
		}
		if (options.nsid !== undefined) {
			location.nsid = options.nsid;
		}
		if (dotPath !== null && dotPath.length > 0) {
			location.path = dotPath;
		}

		const hasLocation =
			location.file !== undefined || location.nsid !== undefined || location.path !== undefined;

		return {
			severity: 'error',
			code: options.code,
			message,
			...(hasLocation ? { location } : undefined),
		};
	});
};
