import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { LexiconConfig } from '../config.ts';
import { type LexiconLockfile, readLockfile } from '../lockfile.ts';

/** throwaway project directory, deleted on disposal */
export interface TestProject extends AsyncDisposable {
	/** absolute path to the project */
	root: string;
	/** writes a file, serializing anything other than strings to JSON */
	write(file: string, contents: unknown): Promise<void>;
	/** replaces the project's configuration */
	configure(config: LexiconConfig): Promise<void>;
	/** deletes a file */
	remove(file: string): Promise<void>;
	/** reads a file as text */
	read(file: string): Promise<string>;
	/** reads a file as JSON */
	// oxlint-disable-next-line typescript/no-explicit-any -- tests know what they wrote
	readJson(file: string): Promise<any>;
	/** checks if a file exists */
	exists(file: string): Promise<boolean>;
	/** reads the dependencies in the lockfile, which has to exist */
	locked(): Promise<LexiconLockfile['dependencies']>;
}

/**
 * creates a project in a temporary directory.
 *
 * @param config configuration, which has to be serializable to JSON
 * @param files other files to write, see `TestProject.write`
 * @returns disposable project
 */
export const createProject = async (
	config?: LexiconConfig,
	files: Record<string, unknown> = {},
): Promise<TestProject> => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-test-')));

	const project: TestProject = {
		root,
		async write(file, contents) {
			const filename = path.join(root, file);

			await fs.mkdir(path.dirname(filename), { recursive: true });
			await fs.writeFile(filename, typeof contents === 'string' ? contents : JSON.stringify(contents));
		},
		configure(config) {
			return project.write('lex.config.js', `export default ${JSON.stringify(config)};\n`);
		},
		remove(file) {
			return fs.rm(path.join(root, file));
		},
		read(file) {
			return fs.readFile(path.join(root, file), 'utf8');
		},
		async readJson(file) {
			return JSON.parse(await project.read(file));
		},
		async exists(file) {
			return await fs.access(path.join(root, file)).then(
				() => true,
				() => false,
			);
		},
		async locked() {
			return (await readLockfile(root)).lockfile!.dependencies;
		},
		async [Symbol.asyncDispose]() {
			await fs.rm(root, { recursive: true, force: true });
		},
	};

	if (config !== undefined) {
		await project.configure(config);
	}
	for (const file in files) {
		await project.write(file, files[file]);
	}

	return project;
};
