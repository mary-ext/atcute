import { spawn } from 'node:child_process';

import type { FormatterConfig } from './config.ts';

/** formats source code */
export interface Formatter {
	/**
	 * formats the given code
	 *
	 * @param code source code to format
	 * @param filepath filepath hint for language detection and config resolution
	 * @returns formatted code
	 */
	format(code: string, filepath: string): Promise<string>;
	/** releases any resources held by the formatter */
	dispose(): Promise<void>;
}

const inferPrettierParser = (filepath: string): string => {
	if (filepath.endsWith('.ts') || filepath.endsWith('.tsx')) {
		return 'typescript';
	}
	if (filepath.endsWith('.json')) {
		return 'json';
	}
	if (filepath.endsWith('.md') || filepath.endsWith('.markdown')) {
		return 'markdown';
	}
	return 'typescript';
};

// #region semaphore

interface Lock {
	release(): void;
}

class Semaphore {
	private waiting: (() => void)[] = [];
	private active = 0;
	private max: number;

	constructor(max: number) {
		this.max = max;
	}

	acquire(): Promise<Lock> {
		const lock: Lock = {
			release: () => {
				this.active--;
				const next = this.waiting.shift();
				if (next) {
					this.active++;
					next();
				}
			},
		};

		if (this.active < this.max) {
			this.active++;
			return Promise.resolve(lock);
		}

		const { promise, resolve } = Promise.withResolvers<Lock>();
		this.waiting.push(() => resolve(lock));
		return promise;
	}
}

// #endregion

const createBaseFormatter = async (config: FormatterConfig, root: string): Promise<Formatter> => {
	switch (config.type) {
		case 'prettier': {
			const prettier = await import('prettier');
			const prettierConfig = await prettier.resolveConfig(root, { editorconfig: true });

			return {
				async format(code, filepath) {
					return prettier.format(code, { ...prettierConfig, parser: inferPrettierParser(filepath) });
				},
				async dispose() {},
			};
		}
		case 'kempt': {
			const { format } = await import('@oomfware/kempt');
			const options = {
				indentWidth: config.indentWidth,
				lineWidth: config.lineWidth,
				useTabs: config.useTabs,
			};

			return {
				async format(code, filepath) {
					// kempt only understands JavaScript/TypeScript; pass other files (JSON, Markdown) through untouched
					if (!/\.[cm]?[jt]sx?$/.test(filepath)) {
						return code;
					}
					return format(code, options);
				},
				async dispose() {},
			};
		}
		case 'command': {
			// the template uses {filepath} as a placeholder, which is passed as a
			// positional argument to sh to avoid shell injection via filenames
			const shellCmd = config.command.replaceAll('{filepath}', '"$1"');
			const semaphore = new Semaphore(config.concurrency);

			return {
				async format(code, filepath) {
					const lock = await semaphore.acquire();

					try {
						return await new Promise<string>((resolve, reject) => {
							const child = spawn('sh', ['-c', shellCmd, 'sh', filepath], {
								stdio: ['pipe', 'pipe', 'pipe'],
							});

							const stdoutChunks: Buffer[] = [];
							const stderrChunks: Buffer[] = [];

							child.stdout.on('data', (chunk: Buffer) => {
								stdoutChunks.push(chunk);
							});

							child.stderr.on('data', (chunk: Buffer) => {
								stderrChunks.push(chunk);
							});

							child.on('error', reject);

							child.on('close', (exitCode: number | null) => {
								if (exitCode !== 0) {
									const stderr = Buffer.concat(stderrChunks).toString();
									reject(new Error(`formatter exited with code ${exitCode}:\n${stderr}`));
								} else {
									resolve(Buffer.concat(stdoutChunks).toString());
								}
							});

							child.stdin.end(code);
						});
					} finally {
						lock.release();
					}
				},
				async dispose() {},
			};
		}
		case 'lsp': {
			const { createLspClient } = await import('./lsp-client.ts');
			const client = await createLspClient(config.command, root);
			const semaphore = new Semaphore(1);

			return {
				async format(code, filepath) {
					const lock = await semaphore.acquire();
					try {
						return await client.formatDocument(code, filepath);
					} finally {
						lock.release();
					}
				},
				async dispose() {
					await client.dispose();
				},
			};
		}
	}
};

// upper bound on `'auto'` passes; a formatter that has not stabilized by here is unlikely to, and
// may be oscillating, so stop rather than loop forever
const MAX_AUTO_PASSES = 5;

const withPasses = (
	base: Formatter,
	passes: 'auto' | number,
	onWarning?: (message: string, filepath: string) => void,
): Formatter => {
	if (passes === 1) {
		return base;
	}

	return {
		async format(code, filepath) {
			let current = await base.format(code, filepath);

			if (passes === 'auto') {
				for (let pass = 1; pass < MAX_AUTO_PASSES; pass++) {
					const next = await base.format(current, filepath);
					if (next === current) {
						return next;
					}
					current = next;
				}

				onWarning?.(`formatter did not stabilize after ${MAX_AUTO_PASSES} passes`, filepath);
				return current;
			}

			for (let pass = 1; pass < passes; pass++) {
				current = await base.format(current, filepath);
			}
			return current;
		},
		async dispose() {
			await base.dispose();
		},
	};
};

/** options for creating a formatter instance */
export interface CreateFormatterOptions {
	/** optional callback invoked for non-fatal formatter warnings */
	onWarning?: (message: string, filepath: string) => void;
}

/**
 * creates a formatter from the given configuration
 *
 * @param config formatter configuration
 * @param root project root for config resolution
 * @param options optional callbacks
 * @returns a formatter instance, repeating per `config.passes`
 */
export const createFormatter = async (
	config: FormatterConfig,
	root: string,
	options: CreateFormatterOptions = {},
): Promise<Formatter> => {
	const base = await createBaseFormatter(config, root);
	// kempt is idempotent, so it has no `passes` knob and always runs once
	const passes = config.type === 'kempt' ? 1 : config.passes;
	return withPasses(base, passes, options.onWarning);
};
