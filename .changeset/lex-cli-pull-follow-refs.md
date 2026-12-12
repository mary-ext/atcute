---
'@atcute/lex-cli': minor
---

add opt-in `dependencies.followRefs` to transitively pull referenced external lexicons over AT
Protocol

```ts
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
