import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { playwright } from '@vitest/browser-playwright';
import { exports as resolveExports, imports as resolveImports } from 'resolve.exports';
import { type Plugin, defineConfig } from 'vitest/config';

interface WorkspacePackage {
	name: string;
	dir: string;
	manifest: Record<string, unknown>;
}

const PACKAGE_SPECIFIER_RE = /^@atcute\/[^/]+/;
const PACKAGE_DIR_RE = /^packages\/[^/]+\/[^/]+(?=\/(?!node_modules\/))/;

/**
 * resolves workspace packages to their TypeScript sources, so tests run against the working tree instead of
 * whatever `dist/` was last built.
 *
 * @returns vite plugin
 */
const workspaceSource = (): Plugin => {
	const byName = new Map<string, WorkspacePackage>();
	const byDir = new Map<string, WorkspacePackage>();

	for (const file of globSync('packages/*/*/package.json', { cwd: import.meta.dirname })) {
		const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, file), 'utf8'));
		const pkg: WorkspacePackage = { name: manifest.name, dir: path.dirname(file), manifest };

		byName.set(pkg.name, pkg);
		byDir.set(pkg.dir, pkg);
	}

	return {
		name: 'atcute:workspace-source',
		enforce: 'pre',
		resolveId: {
			filter: { id: /^(?:#|@atcute\/)/ },
			handler(id, importer) {
				const isImport = id.startsWith('#');

				let pkg: WorkspacePackage | undefined;
				if (!isImport) {
					pkg = byName.get(PACKAGE_SPECIFIER_RE.exec(id)?.[0] ?? '');
				} else if (importer !== undefined) {
					const relative = path.relative(import.meta.dirname, importer);
					pkg = byDir.get(PACKAGE_DIR_RE.exec(relative)?.[0] ?? '');
				}

				if (pkg === undefined) {
					return;
				}

				const options = { conditions: this.environment.config.resolve.conditions, unsafe: true };
				const targets = isImport
					? resolveImports(pkg.manifest, id, options)
					: resolveExports(pkg.manifest, id, options);

				for (const target of targets ?? []) {
					const source = target.replace(/^\.\/dist\//, 'lib/').replace(/\.js$/, '.ts');
					const file = path.join(import.meta.dirname, pkg.dir, source);

					if (existsSync(file)) {
						return file;
					}
				}
			},
		},
	};
};

/**
 * serves what browser tests can't stub, as `fetch` has to go out for browsers to treat its response
 * differently.
 *
 * @returns vite plugin
 */
const testEndpoints = (): Plugin => {
	return {
		name: 'atcute:test-endpoints',
		configureServer(server) {
			server.middlewares.use('/__test/redirect', (_req, res) => {
				res.writeHead(307, { location: '/' }).end();
			});
		},
	};
};

// package scripts run this config from their own directory, which narrows the run down to that package
const cwd = process.cwd();
const dir = cwd === import.meta.dirname ? path.join(cwd, 'packages') : cwd;

export default defineConfig({
	plugins: [workspaceSource()],
	test: {
		dir,
		coverage: {
			include: [`${path.relative(import.meta.dirname, dir)}/**/lib/**/*.ts`],
			exclude: ['**/*.{test,bench}.ts', '**/_test-util/**', '**/lib/lexicons/types/**'],
		},
		projects: [
			{
				extends: true,
				test: {
					name: 'node',
					include: ['**/lib/**/*.test.ts'],
					exclude: ['**/node_modules/**', '**/*.browser.test.ts', '**/xrpc-server-bun/**'],
					pool: 'threads',
				},
			},
			{
				extends: true,
				plugins: [testEndpoints()],
				test: {
					name: 'browser',
					include: ['**/*.browser.test.ts'],
					exclude: ['**/node_modules/**'],
					browser: {
						enabled: true,
						provider: playwright(),
						headless: true,
						instances: [{ browser: 'chromium' }],
						screenshotFailures: false,
					},
				},
			},
		],
	},
});
