---
'@atcute/did-plc': patch
---

fix schemas dropping map keys like `constructor`, which made valid operations fail verification, and
accepting arrays as maps
