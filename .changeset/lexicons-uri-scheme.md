---
'@atcute/lexicons': patch
---

match RFC 3986 schemes in `isGenericUri`, accepting `+`, `-` and `.` (`content-type:text/plan`) and
rejecting a leading digit or `_`
