---
'@atcute/lex-cli': patch
---

stop generating a minimum of 0 for integers that only have a `maximum`, and generate a `minimum` of
0 or below when there's no `maximum`
