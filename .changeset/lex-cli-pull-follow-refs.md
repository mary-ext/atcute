---
'@atcute/lex-cli': minor
---

add opt-in `dependencies.followRefs` to transitively pull external lexicon references over AT
Protocol

when `dependencies.followRefs: true` is enabled, `lex-cli pull` walks external references from both
authored `lexicons` and pulled `dependencies.sources` (`git` or `atproto`) and fetches any remaining
unresolved NSIDs via AT Protocol lexicon resolution.

- skips NSIDs already satisfied by `lexicons`, other `dependencies.sources`, or `generate.imports` /
  `generate.mappings`, and ignores soft `knownValues` tokens
- records `requiredBy` in `lex.lock.json` and prunes transitive entries once nothing references them
- reports unresolvable transitive NSIDs with diagnostics naming the referencing document
- `dependencies.sources` may be omitted when `followRefs: true`, allowing projects that author their
  own lexicons to pull referenced third-party schemas without listing them manually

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
