---
'@atcute/lexicons': patch
---

reject CIDs in `isCid` whose base32 sets bits that the multihash length or the padding leave at zero
