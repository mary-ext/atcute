import type { CommandOutcome } from '../diagnostics.ts';

/**
 * lists the diagnostics of a command, along with what they're about.
 *
 * @param outcome command outcome
 * @returns diagnostics formatted as `code` or `code: nsid`
 */
export const summarize = (outcome: CommandOutcome<unknown>): string[] => {
	return outcome.diagnostics.map(({ code, location }) => {
		return location?.nsid !== undefined ? `${code}: ${location.nsid}` : code;
	});
};
