---
'@atcute/lex-cli': major
---

replace `generate.files`, `export.files`, and `pull` with top-level `lexicons` and `dependencies`

authored lexicons now live under `lexicons` and vendored third-party lexicons under `dependencies`.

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
