import pc from 'picocolors';

/** severity level of a diagnostic entry */
export type DiagnosticSeverity = 'error' | 'warning';

/** source location associated with a diagnostic */
export interface DiagnosticLocation {
	/** path to the file, relative to project root when available */
	file?: string;
	/** lexicon NSID associated with the diagnostic */
	nsid?: string;
	/** dot-separated path into the config or lexicon document */
	path?: string;
}

/** structured error or warning produced by lex-cli operations */
export interface Diagnostic {
	/** whether this diagnostic is a fatal error or a non-fatal warning */
	severity: DiagnosticSeverity;
	/** machine-readable identifier for this diagnostic kind */
	code: string;
	/** human-readable description of the issue */
	message: string;
	/** optional actionable suggestion to resolve the issue */
	hint?: string;
	/** optional source location */
	location?: DiagnosticLocation;
}

/** standardized process exit code: 0 = ok, 1 = error, 2 = drift or pending work */
export type CommandExitCode = 0 | 1 | 2;

/** exit code for a successful run with no errors or drift */
export const EXIT_OK: CommandExitCode = 0;

/** exit code for errors (invalid config/schema, network failure, refused action) */
export const EXIT_ERROR: CommandExitCode = 1;

/** exit code for detected drift or pending work (e.g. pull --frozen) */
export const EXIT_DRIFT: CommandExitCode = 2;

/** structured return value shared by all programmatic command runners */
export interface CommandOutcome<T = undefined> {
	/** true when the command completed with exit code 0 */
	ok: boolean;
	/** exit code corresponding to the outcome */
	exitCode: CommandExitCode;
	/** diagnostics collected during execution */
	diagnostics: Diagnostic[];
	/** command-specific result payload, when available */
	result?: T;
}

/**
 * checks whether any diagnostic in the list has severity `'error'`
 *
 * @param diagnostics diagnostics to inspect
 * @returns true if at least one error diagnostic is present
 */
export const hasErrors = (diagnostics: readonly Diagnostic[]): boolean => {
	return diagnostics.some((d) => d.severity === 'error');
};

/**
 * extracts a concise human-readable message from an unknown thrown error
 *
 * @param err caught value
 * @returns formatted error message string
 */
export const formatErrorMessage = (err: unknown): string => {
	if (err instanceof Error) {
		return err.message;
	}
	return String(err);
};

const formatLocation = (location: DiagnosticLocation): string => {
	const parts: string[] = [];

	if (location.file !== undefined) {
		parts.push(location.file);
	}
	if (location.nsid !== undefined) {
		parts.push(location.file !== undefined ? `(${location.nsid})` : location.nsid);
	}
	if (location.path !== undefined) {
		parts.push(`at .${location.path}`);
	}

	return parts.join(' ');
};

/**
 * renders diagnostics for terminal output
 *
 * @param diagnostics diagnostics to format
 * @returns multi-line formatted string (empty if no diagnostics)
 */
export const formatDiagnosticsHuman = (diagnostics: readonly Diagnostic[]): string => {
	if (diagnostics.length === 0) {
		return '';
	}

	const lines: string[] = [];

	for (const d of diagnostics) {
		const label = d.severity === 'error' ? pc.bold(pc.red(`error`)) : pc.bold(pc.yellow(`warning`));
		const loc = d.location ? formatLocation(d.location) : '';
		const header = loc
			? `${label} ${pc.dim(`[${d.code}]`)} ${pc.cyan(loc)}`
			: `${label} ${pc.dim(`[${d.code}]`)}`;

		lines.push(`${header}: ${d.message}`);
		if (d.hint !== undefined) {
			lines.push(`  ${pc.dim(`hint:`)} ${d.hint}`);
		}
	}

	return lines.join('\n');
};
