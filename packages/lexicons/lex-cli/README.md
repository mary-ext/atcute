# @atcute/lex-cli

CLI for generating TypeScript schemas, validating, exporting, and managing AT Protocol lexicon
documents.

```sh
npm install -D @atcute/lex-cli
```

## quick start

create a `lex.config.ts` (or `lex.config.js`) file declaring your project's authored `lexicons` and
where to emit generated TypeScript types and runtime validators:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	lexicons: ['lexicons/**/*.json'],
	generate: {
		outdir: 'src/lexicons/',
	},
});
```

then run:

```sh
npm exec lex-cli generate
```

the CLI searches upward from the current working directory for `lex.config.ts` or `lex.config.js`
(override with `-c`/`--config`).

## commands

| command                                       | description                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `lex-cli generate`                            | generate TypeScript types and validators from `lexicons` and `dependencies`        |
| `lex-cli pull [--update [pat...]] [--frozen]` | sync vendored dependencies with `lex.lock.json`, update upstream, or check offline |
| `lex-cli export`                              | write authored `lexicons` as canonical JSON                                        |
| `lex-cli check`                               | validate config, schemas, lint refinements, duplicates, and cross-document refs    |
| `lex-cli resolve <nsid>`                      | walk DNS -> DID -> PDS -> record proof -> schema -> lint, naming any failing hop   |

every command accepts `--json` for machine-readable output. exit codes are standardized across
commands: `0` for ok, `1` for errors, and `2` for detected drift (such as `pull --frozen`).

## authoring with TypeScript

instead of writing JSON by hand, you can author lexicons with `@atcute/lexicon-doc/builder`:

```ts
// file: lexicons-src/com/example/bookmark.ts
import { array, document, object, record, required, string } from '@atcute/lexicon-doc/builder';

export default document({
	id: 'com.example.bookmark',
	defs: {
		main: record({
			key: 'tid',
			description: 'a saved link to come back to later',
			record: object({
				properties: {
					subject: required(string({ format: 'uri' })),
					createdAt: required(string({ format: 'datetime' })),
					tags: array({ items: string(), description: 'tags for organizing bookmarks' }),
				},
			}),
		}),
	},
});
```

point `lexicons` at your TypeScript files, and optionally configure `export` to emit canonical JSON
for distribution or publishing:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	lexicons: ['lexicons-src/**/*.ts'],
	generate: {
		outdir: 'src/lexicons/',
	},
	export: {
		outdir: 'lexicons/',
		clean: true,
	},
});
```

```sh
npm exec lex-cli export
npm exec lex-cli generate
```

## vendored dependencies

configure `dependencies` to pull third-party lexicons into a dedicated directory. `pull` writes
canonical JSON without `$type` and records DAG-CBOR integrity CIDs alongside upstream provenance in
`lex.lock.json` next to your config file.

### git sources

pull schemas from git repositories via sparse checkout:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	dependencies: {
		outdir: 'lexicons-vendor/',
		clean: true,
		sources: [
			{
				type: 'git',
				remote: 'https://github.com/bluesky-social/atproto.git',
				ref: 'main',
				pattern: ['lexicons/com/atproto/**/*.json'],
			},
		],
	},
	generate: {
		outdir: 'src/lexicons/',
	},
});
```

### atproto sources

pull schemas directly from the AT Protocol network with DNS authority and signed CAR/MST proof
verification:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	dependencies: {
		outdir: 'lexicons-vendor/',
		sources: [
			{
				type: 'atproto',
				mode: 'nsids',
				nsids: ['app.bsky.feed.post', 'app.bsky.actor.profile'],
			},
			{
				type: 'atproto',
				mode: 'authority',
				authority: 'standard.site',
				pattern: ['site.standard.*'], // optional
			},
		],
	},
	generate: {
		outdir: 'src/lexicons/',
	},
});
```

### transitive references (`followRefs`)

set `dependencies.followRefs: true` to automatically resolve external NSIDs referenced by your
authored `lexicons` or pulled `sources` (`git` or `atproto`) over AT Protocol. transitive entries
record `requiredBy` in `lex.lock.json` and are pruned once nothing references them; soft
`knownValues` tokens are ignored.

when `followRefs: true`, `sources` can be omitted if you only want to pull schemas referenced by
your own `lexicons`:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	lexicons: ['lexicons-src/**/*.ts'],
	dependencies: {
		outdir: 'lexicons-vendor/',
		followRefs: true,
	},
	generate: {
		outdir: 'src/lexicons/',
		imports: ['@atcute/atproto'],
	},
});
```

### syncing, updating, and CI

```sh
# fetch newly configured or missing entries; leave already-locked entries untouched
npm exec lex-cli pull

# re-resolve upstream sources (or specific NSIDs / .* wildcards) and update lex.lock.json
# if an upstream fetch fails, existing on-disk files and lock entries are preserved
npm exec lex-cli pull --update
npm exec lex-cli pull --update com.example.*

# read-only offline CI verification (exits 2 on config or on-disk drift)
npm exec lex-cli pull --frozen
npm exec lex-cli check
```

## external references

when your lexicons reference namespaces shipped by an npm package (like `@atcute/atproto` or
`@atcute/bluesky`), list those packages under `generate.imports`:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	lexicons: ['lexicons/**/*.json'],
	generate: {
		outdir: 'src/lexicons/',
		imports: ['@atcute/atproto', '@atcute/bluesky'],
	},
});
```

for packages without `atcute:lexicons` metadata, or custom import layouts, use `generate.mappings`:

```ts
// file: lex.config.ts
import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	lexicons: ['lexicons/**/*.json'],
	generate: {
		outdir: 'src/lexicons/',
		mappings: [
			{
				nsid: ['com.atproto.*'],
				imports: (nsid) => {
					const specifier = nsid.slice('com.atproto.'.length).replaceAll('.', '/');
					return { type: 'namespace', from: `@atcute/atproto/types/${specifier}` };
				},
			},
		],
	},
});
```

### publishing schema packages

if you publish generated schemas as a library, add `atcute:lexicons` to your `package.json` so
downstream projects can reference it via `generate.imports`:

```json
{
	"name": "@example/my-schemas",
	"atcute:lexicons": {
		"mappings": {
			"com.example.*": {
				"type": "namespace",
				"path": "./types/{{nsid_remainder}}"
			}
		}
	}
}
```

template placeholders supported in `path`:

- leading `.` or `./` expands to the package name (`.` -> `@example/my-schemas`, `./types/foo` ->
  `@example/my-schemas/types/foo`)
- `{{nsid}}` — full NSID with dots replaced by slashes (`com/example/foo/bar`)
- `{{nsid_prefix}}` — prefix before `.*` (`com/example`)
- `{{nsid_remainder}}` — remainder after the prefix (`foo/bar`)

## formatting

generated and exported files are formatted with
[`@oomfware/kempt`](https://www.npmjs.com/package/@oomfware/kempt) by default. you can switch to
Prettier, an external command, or an LSP formatter via `formatter`:

```ts
// prettier (requires prettier installed as a peer dependency)
formatter: { type: 'prettier' }

// external CLI command ({filepath} is passed safely as a positional argument)
formatter: { type: 'command', command: 'oxfmt --stdin-filepath {filepath}', concurrency: 4 }

// LSP server (e.g. oxfmt --lsp)
formatter: { type: 'lsp', command: 'oxfmt --lsp', passes: 2 }
```
