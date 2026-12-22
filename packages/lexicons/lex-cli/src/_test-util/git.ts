import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { runGit } from '../git.ts';

// the user's configuration could sign commits, run hooks, or rewrite remotes
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const data = (contents: string): string => `data ${Buffer.byteLength(contents)}\n${contents}\n`;

/** throwaway git repository to pull from, deleted on disposal */
export interface TestRemote extends AsyncDisposable {
	/** remote to pull from */
	url: string;
	/** commits to the main branch, replacing all files. returns the commit hash */
	commit(files: Record<string, unknown>): Promise<string>;
}

/**
 * creates an empty git repository in a temporary directory.
 *
 * @returns disposable repository
 */
export const createRemote = async (): Promise<TestRemote> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-test-remote-'));
	let commits = 0;

	await runGit(['init', '--quiet', '--bare', '--initial-branch=main', dir]);

	return {
		url: dir,
		async commit(files) {
			const time = 1_700_000_000 + ++commits;

			let stream = `commit refs/heads/main\nmark :1\n`;
			stream += `committer test <test@example.com> ${time} +0000\n`;
			stream += data(`commit ${commits}`);
			if (commits > 1) {
				stream += `from refs/heads/main^0\n`;
			}

			stream += `deleteall\n`;
			for (const file in files) {
				stream += `M 100644 inline ${file}\n${data(JSON.stringify(files[file]))}`;
			}
			stream += `get-mark :1\n`;

			// a single process, where adding, committing and looking up the hash would take three
			const { stdout } = await runGit(['-C', dir, 'fast-import', '--quiet'], { stdin: stream });
			return stdout.trim();
		},
		async [Symbol.asyncDispose]() {
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
};
