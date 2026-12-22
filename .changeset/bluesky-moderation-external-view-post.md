---
'@atcute/bluesky-moderation': minor
---

add a `post` option to `moderateExternalView()`

without it, a keyword on a link card covered both the post and the card, and cards on the viewer's
own posts or on posts by accounts they follow could be covered when the post itself was not. pass
the embedding post when moderating its card:

```ts
moderateExternalView(embed.external, ctx, { post });
```
