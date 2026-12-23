# @atcute/crypto

## 3.1.1

### Patch Changes

- 438ffd1: reject P-256 private keys that are out of range or of the wrong length, and public keys
  that are hybrid or of the wrong length, in all WebCrypto runtimes instead of leaving it up to the
  runtime
- Updated dependencies [69aff08]
  - @atcute/multibase@1.2.6

## 3.1.0

### Minor Changes

- 864b44e: add `importPublicKey()` and `importPrivateKey()` helpers for importing parsed multikey
  and DID controller key material

## 3.0.0

### Major Changes

- 94663d1: remove `importCryptoKey()` and `importCryptoKeyPair()` from `P256PublicKey`,
  `P256PrivateKey`, and `P256PrivateKeyExportable`

  use `importRaw()` instead for backend-agnostic key import

### Minor Changes

- afabcdd: export `compressPoint()`, `uncompressP256Point()`, `isCompressedPoint()`, and
  `isUncompressedPoint()` helpers

### Patch Changes

- 80d1dfc: use `node:crypto` backend for P-256 on Node.js and Bun
- b8a4c4a: optimize `uncompressP256Point()` using an addition chain for the P-256 modular square
  root and `DataView` 64-bit reads/writes
- e8afd54: keep `P256PrivateKey` non-extractable on WebCrypto when imported without a public key
- a868927: align secp256k1 JWK exports across Node.js and web backends
- f69f007: validate secp256k1 private key scalars and verify keypairs in `importRaw()` by deriving
  and comparing the public key instead of signing and verifying a challenge
- ce7674a: fix `Secp256k1PublicKey.exportPublicKey()` throwing on Node.js when exporting keys
  imported from compressed bytes
- d42bf0e: short-circuit non-64-byte signatures in Node.js `Secp256k1PublicKey.verify()`
- 6095b5a: validate and normalize secp256k1 public keys on `importRaw()`
- 3354667: copy private key bytes in `Secp256k1PrivateKey.importRaw()` and
  `Secp256k1PrivateKeyExportable.importRaw()` on web so mutating or wiping the caller's buffer does
  not affect the keypair
- 60128e2: optimize low-S signature checks and normalization using direct byte operations instead of
  BigInt
- 8f11ca8: wipe temporary PKCS#8 DER buffers after private key import and export, and return
  standalone 32-byte buffers from `exportPrivateKey('raw')`

## 2.4.4

### Patch Changes

- 81875d8: fix type error when deriving a public key from a private `KeyObject`

## 2.4.3

### Patch Changes

- c0fde37: fix `exportPrivateKey()` throwing a `RangeError` for keys created via `importRaw()`,
  affecting p256 everywhere and secp256k1 on Node.js
- Updated dependencies [72fe990]
- Updated dependencies [87f3666]
- Updated dependencies [89f5536]
- Updated dependencies [d18b465]
- Updated dependencies [06d2f55]
- Updated dependencies [9738798]
- Updated dependencies [ffea168]
- Updated dependencies [ea64aa0]
  - @atcute/uint8array@1.1.5
  - @atcute/multibase@1.2.5

## 2.4.2

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/multibase@1.2.4
  - @atcute/uint8array@1.1.3

## 2.4.1

### Patch Changes

- 72987d7: try compressed point import
- Updated dependencies [76aa79d]
  - @atcute/multibase@1.2.0

## 2.4.0

### Minor Changes

- 812b68e: make Deno runtime try node:crypto if available

## 2.3.0

### Minor Changes

- 4574af8: allow exporting keys imported via PrivateKeyExportable classes

## 2.2.6

### Patch Changes

- 141bc68: upgrade noble/secp256k1 dependency

## 2.2.5

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [b30da0e]
  - @atcute/uint8array@1.0.5
  - @atcute/multibase@1.1.6

## 2.2.4

### Patch Changes

- 559ce56: fix typing issue around Uint8Array in the p256 keypair
- 6ab1823: `P256PublicKey.importRaw(publicKey)` no longer throws cryptic errors when importing
  compressed P256 keys on Firefox and Safari.

  note that `P256PrivateKey.importRaw(privateKey)` will still throw cryptic errors on Firefox, this
  is not something that can be remedied on this side. either wait for Firefox 143 stable release or
  manually pass a public key as the second argument.

- Updated dependencies [a0471dd]
- Updated dependencies [5241c38]
  - @atcute/multibase@1.1.5
  - @atcute/uint8array@1.0.4

## 2.2.3

### Patch Changes

- 6673400: include `type` and `jwtAlg` as part of PublicKey interface
- Updated dependencies [0e6e5eb]
  - @atcute/uint8array@1.0.3
  - @atcute/multibase@1.1.5

## 2.2.2

### Patch Changes

- Updated dependencies [ede65cf]
  - @atcute/uint8array@1.0.2
  - @atcute/multibase@1.1.4

## 2.2.1

### Patch Changes

- Updated dependencies [5aedfc5]
  - @atcute/multibase@1.1.3
