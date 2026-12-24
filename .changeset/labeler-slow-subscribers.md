---
'@atcute/labeler': major
---

let slow subscribers catch up instead of throwing `ConsumerTooSlowError`

this also fixes batches of more than 64 labels disconnecting every live subscriber.
