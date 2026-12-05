---
'@atcute/identity': major
---

`getVerificationMaterial()` now takes in a predicate object.

```ts
// before
getVerificationMaterial(doc, '#atproto');

// after
getVerificationMaterial(doc, {
	id: '#atproto',
	types: ['Multikey', 'EcdsaSecp256r1VerificationKey2019', 'EcdsaSecp256k1VerificationKey2019'],
});
```

you can now pass in the types that are expected of the key.
