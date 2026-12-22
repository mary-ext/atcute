import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Nsid } from '@atcute/lexicons/syntax';

import type { GitSourceConfig } from '../config.ts';
import { type Diagnostic, formatErrorMessage } from '../diagnostics.ts';
import { GitError, runGit } from '../git.ts';
import { parseLexiconJson } from '../lexicon-loader.ts';

import type { PullSourceResult, PulledLexicon, SourceLocation } from './types.ts';

/** options controlling git source pulling */
export interface PullGitSourceOptions {
	/** optional commit SHA to check out instead of advancing to the remote HEAD */
	rev?: string;
}

const checkoutPinnedRev = async (
	source: GitSourceConfig,
	rev: string,
	cloneDir: string,
): Promise<boolean> => {
	await fs.mkdir(cloneDir, { recursive: true });
	try {
		await runGit(['-C', cloneDir, 'init'], { timeoutMs: 10_000 });
		await runGit(['-C', cloneDir, 'remote', 'add', 'origin', source.remote], { timeoutMs: 10_000 });
		await runGit(['-C', cloneDir, 'sparse-checkout', 'init', '--no-cone'], { timeoutMs: 10_000 });
		await runGit(['-C', cloneDir, 'sparse-checkout', 'set', '--no-cone', ...source.pattern], {
			timeoutMs: 30_000,
		});
		await runGit(['-C', cloneDir, 'fetch', '--filter=blob:none', '--depth', '1', 'origin', rev], {
			timeoutMs: 60_000,
		});
		await runGit(['-C', cloneDir, 'checkout', '--detach', 'FETCH_HEAD'], { timeoutMs: 30_000 });
		return true;
	} catch {
		await fs.rm(cloneDir, { recursive: true, force: true });
		return false;
	}
};

/**
 * pulls lexicon documents from a git repository source
 *
 * @param source git source configuration
 * @param options optional pinned revision override
 * @returns pulled lexicons, resolved commit hash, and diagnostics
 */
export const pullGitSource = async (
	source: GitSourceConfig,
	options: PullGitSourceOptions = {},
): Promise<PullSourceResult> => {
	const pulled = new Map<Nsid, PulledLexicon>();
	const diagnostics: Diagnostic[] = [];

	const tempParent = await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-pull-'));
	const cloneDir = path.join(tempParent, 'repo');

	try {
		let checkedOut = false;
		if (options.rev !== undefined) {
			checkedOut = await checkoutPinnedRev(source, options.rev, cloneDir);
		}

		if (!checkedOut) {
			try {
				await runGit(
					[
						'clone',
						'--filter=blob:none',
						'--depth',
						'1',
						'--sparse',
						...(source.ref ? ['--branch', source.ref, '--single-branch'] : []),
						source.remote,
						cloneDir,
					],
					{ timeoutMs: 60_000 },
				);
			} catch (err) {
				const detail = err instanceof GitError ? err.stderr.trim() || err.message : formatErrorMessage(err);
				diagnostics.push({
					severity: 'error',
					code: 'pull_git_error',
					message: `git clone failed for ${source.remote}: ${detail}`,
				});
				return { pulled, diagnostics };
			}

			try {
				await runGit(['-C', cloneDir, 'sparse-checkout', 'set', '--no-cone', ...source.pattern], {
					timeoutMs: 30_000,
				});
			} catch (err) {
				const detail = err instanceof GitError ? err.stderr.trim() || err.message : formatErrorMessage(err);
				diagnostics.push({
					severity: 'error',
					code: 'pull_git_error',
					message: `git sparse-checkout failed for ${source.remote}: ${detail}`,
				});
				return { pulled, diagnostics };
			}
		}

		const matchedSet = new Set<string>();
		for await (const filename of fs.glob(source.pattern, { cwd: cloneDir })) {
			if (matchedSet.has(filename)) {
				continue;
			}
			const absolute = path.join(cloneDir, filename);
			try {
				const stat = await fs.stat(absolute);
				if (stat.isFile()) {
					matchedSet.add(filename);
				}
			} catch {
				// ignore unreadable entries
			}
		}
		const matchedFiles = [...matchedSet].toSorted();

		for (const filename of matchedFiles) {
			const absolute = path.join(cloneDir, filename);
			const normalizedRelPath = filename.replaceAll('\\', '/');
			const location: SourceLocation = {
				absolutePath: absolute,
				relativePath: normalizedRelPath,
				sourceDescription: source.remote,
			};

			let raw: string;
			try {
				raw = await fs.readFile(absolute, 'utf8');
			} catch (err) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_read_error',
					message: `file read error when pulling ${source.remote}: ${formatErrorMessage(err)}`,
					location: { file: normalizedRelPath },
				});
				continue;
			}

			const parsed = parseLexiconJson(raw, normalizedRelPath);
			diagnostics.push(...parsed.diagnostics);
			if (parsed.doc === undefined) {
				continue;
			}

			const existing = pulled.get(parsed.doc.id);
			if (existing !== undefined) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_duplicate',
					message: `duplicate lexicon "${parsed.doc.id}" in ${source.remote} (already found in ${existing.location.relativePath})`,
					location: { file: normalizedRelPath, nsid: parsed.doc.id },
				});
				continue;
			}

			pulled.set(parsed.doc.id, { nsid: parsed.doc.id, doc: parsed.doc, location });
		}

		let rev: string | undefined;
		try {
			const result = await runGit(['-C', cloneDir, 'rev-parse', 'HEAD'], { timeoutMs: 10_000 });
			rev = result.stdout.trim();
		} catch (err) {
			const detail = err instanceof GitError ? err.stderr.trim() || err.message : formatErrorMessage(err);
			diagnostics.push({
				severity: 'error',
				code: 'pull_git_error',
				message: `git rev-parse failed for ${source.remote}: ${detail}`,
			});
		}

		return { pulled, rev, diagnostics };
	} finally {
		await fs.rm(tempParent, { recursive: true, force: true });
	}
};
