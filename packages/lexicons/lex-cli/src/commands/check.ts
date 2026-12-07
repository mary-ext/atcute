import { type CommandOutcome, EXIT_ERROR, EXIT_OK, hasErrors } from '../diagnostics.ts';
import { loadProject } from '../project.ts';
import { validateCrossReferences } from '../validate.ts';

/** options for running offline project validation */
export interface CheckOptions {
	/** explicit path to `lex.config.{ts,js}` */
	configPath?: string;
	/** working directory for config discovery */
	cwd?: string;
}

/** summary returned by `runCheck` */
export interface CheckResult {
	/** number of owned lexicons validated */
	ownedCount: number;
	/** number of vendored dependency lexicons validated */
	dependencyCount: number;
	/** total number of external cross-document references checked */
	checkedRefsCount: number;
}

/**
 * validates project config, owned and dependency lexicon schemas, lint refinements, duplicate NSIDs, and all
 * cross-document references locally without network access
 *
 * @param options command options
 * @returns structured command outcome with validation counts and all diagnostics
 */
export const runCheck = async (options: CheckOptions = {}): Promise<CommandOutcome<CheckResult>> => {
	const { project, diagnostics } = await loadProject({
		configPath: options.configPath,
		cwd: options.cwd,
	});

	if (project === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const refValidation = validateCrossReferences(project.documents, project.externalMappings);
	diagnostics.push(...refValidation.diagnostics);

	if (project.owned.length === 0 && project.dependencies.length === 0 && !hasErrors(diagnostics)) {
		diagnostics.push({
			severity: 'warning',
			code: 'no_lexicons_found',
			message: `no lexicons found to check`,
		});
	}

	const failed = hasErrors(diagnostics);
	return {
		ok: !failed,
		exitCode: failed ? EXIT_ERROR : EXIT_OK,
		diagnostics,
		result: {
			ownedCount: project.owned.length,
			dependencyCount: project.dependencies.length,
			checkedRefsCount: refValidation.checkedRefsCount,
		},
	};
};
