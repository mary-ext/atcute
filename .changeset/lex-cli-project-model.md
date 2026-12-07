---
'@atcute/lex-cli': major
---

replace `generate.files`, `export.files`, and `pull` with top-level `lexicons` and `dependencies`

authored lexicons now live under top-level `lexicons` and vendored third-party lexicons under
`dependencies`. `generate` reads both (excluding dependencies already mapped via `generate.imports`
or `generate.mappings`), while `export` reads only `lexicons`. overlapping output directories across
`export.outdir`, `dependencies.outdir`, and `generate.outdir` are rejected.

```ts
// before
defineLexiconConfig({
	generate: {
		files: ['lexicons/**/*.json'],
		outdir: 'src/lexicons/',
	},
	pull: {
		outdir: 'lexicons/',
		sources: [/* ... */],
	},
});

// after
defineLexiconConfig({
	dependencies: {
		outdir: 'lexicons/',
		sources: [/* ... */],
	},
	generate: {
		outdir: 'src/lexicons/',
	},
});
```
