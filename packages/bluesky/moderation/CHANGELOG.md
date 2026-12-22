# @atcute/bluesky-moderation

## 6.1.0

### Minor Changes

- 0a3bca8: add `getBadgeKey()` for deduplicating badges, as `getCauseKey()` tells apart the same
  label on different subjects
- 69074c0: add a `post` option to `moderateExternalView()`

  without it, a keyword on a link card covered both the post and the card, and cards on the viewer's
  own posts or on posts by accounts they follow could be covered when the post itself was not. pass
  the embedding post when moderating its card:

  ```ts
  moderateExternalView(embed.external, ctx, { post });
  ```

- 0bb1cdd: add a `notifications` option to `withKeywordFilters()` for matching the posts carried by
  notifications

## 6.0.0

### Major Changes

- 6a44bb7: redesign moderation around composable features and structured surfaces

  ```ts
  // before
  const decision = moderatePost(post, {
  	viewerDid: myDid,
  	prefs: { adultContentEnabled, globalLabelPrefs, prefsByLabelers, hiddenPosts, keywordFilters },
  	labelDefs,
  });
  const ui = getDisplayRestrictions(decision, DisplayContext.ContentList);
  if (ui.filters.length > 0) {
  	// hide from feed
  }

  // after
  const ctx = createModerationContext({
  	viewerDid: myDid,
  	features: [
  		withLabels({ preferences: labelPrefs, definitions }),
  		withRelationships(),
  		withHiddenPosts(hiddenPosts),
  		withKeywordFilters(keywordFilters),
  	],
  });
  const decision = moderatePost(post, ctx);
  const ui = resolveContent(decision, 'list');
  if (ui.filters.length > 0) {
  	// hide from feed
  }
  ```

  `getDisplayRestrictions(decision, context)` is replaced by a resolver per surface:

  | v5 `DisplayContext` | v6                                       |
  | ------------------- | ---------------------------------------- |
  | `ContentList`       | `resolveContent(decision, 'list')`       |
  | `ContentView`       | `resolveContent(decision, 'view')`       |
  | `ContentMedia`      | `resolveContent(decision, 'view').media` |
  | `ProfileList`       | `resolveProfile(decision, 'list')`       |
  | `ProfileView`       | `resolveProfile(decision, 'view')`       |
  | `ProfileMedia`      | `resolveProfile(decision, 'view').media` |
  | `ProfileBio`        | `resolveProfile(decision, 'view').text`  |

  `blurs` and `noOverride` are now `cover.causes` and `cover.noOverride`, where `noOverride` gives
  the reason instead of `true`. `mergeDisplayRestrictions()` is replaced by `mergeCovers()`.

  decisions are now plain arrays of causes, and cause types are strings:

  | v5 `ModerationCauseType` | v6 `type`         | `source`                                                       |
  | ------------------------ | ----------------- | -------------------------------------------------------------- |
  | `Label`                  | `'label'`         | unchanged                                                      |
  | `Blocking`               | `'blocking'`      | unchanged                                                      |
  | `BlockedBy`              | `'blocked-by'`    | none                                                           |
  | `MutedPermanent`         | `'muted'`         | `null` → `{ type: 'direct' }`, list → `{ type: 'list', list }` |
  | `MutedTemporary`         | `'muted'`         | `{ type: 'temporary' }`                                        |
  | `MutedKeyword`           | `'muted-keyword'` | unchanged                                                      |
  | `Hidden`                 | `'hidden'`        | none                                                           |

### Minor Changes

- 6a44bb7: add `getLabelStrings()`, `lookupLabelDefinition()`, `resolveLabelPreference()`, and
  `matchKeywordFilters()`
- 6a44bb7: expand subject moderation coverage

  - add `moderateStarterPack()` and `moderateRecord()`
  - accept quoted post `ViewRecord`s in `moderatePost()`
  - evaluate backing owner profiles and keyword filters in `moderateExternalView()`

### Patch Changes

- 6a44bb7: recognize deprecated `gore` labels in `BUILTIN_LABELS` as an alias for `graphic-media`
- 6a44bb7: validate embedded record shapes in keyword filtering, fall back to raw quoted embeds when
  unhydrated, and avoid recursing into nested quotes
- 6a44bb7: normalize `defaultSetting: 'show'` to `'ignore'`, ignore `severity` on unknown `blurs`
  values, and guard label lookups against prototype properties
- 6a44bb7: honor label expiration (`exp`) and negation (`neg`) when evaluating labels
- 6a44bb7: avoid throwing in `moderateList()` on non-canonical handle-based AT-URIs
- 6a44bb7: do not filter the viewer's own posts when quoting a muted or blocked account
- 6a44bb7: stop covering profile display names and bios when `!warn` is applied at the account level
- Updated dependencies [7d8d23c]
- Updated dependencies [a169011]
- Updated dependencies [7038a1a]
- Updated dependencies [d8be6b5]
- Updated dependencies [c5b1b55]
  - @atcute/lexicons@3.0.1

## 5.0.0

### Major Changes

- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [ff92232]
- Updated dependencies [0ff617d]
- Updated dependencies [ef37fc5]
- Updated dependencies [d78a6a4]
  - @atcute/atproto@5.0.0
  - @atcute/bluesky@5.0.0
  - @atcute/lexicons@3.0.0

## 4.3.0

### Minor Changes

- 6db1326: `ModerationDecision#authorDid` is now `Did | undefined`
- 697fa23: add `moderateExternalView`
- 3a5b424: add `mergeDisplayRestrictions`

### Patch Changes

- 3e92daf: match keyword filters against gallery alt text

## 4.2.2

### Patch Changes

- 9b6b0de: fix `exclude-following` keyword muting checking a quoted post's embed against the wrong
  author.
- Updated dependencies [9882a31]
- Updated dependencies [cb01440]
- Updated dependencies [96c679b]
- Updated dependencies [f31de6d]
- Updated dependencies [0e039ef]
  - @atcute/lexicons@2.0.3

## 4.2.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/lexicons@2.0.2

## 4.2.0

### Minor Changes

- 20d752e: export `BUILTIN_LABELS`, the mapping of Bluesky's built-in label definitions

## 4.1.0

### Minor Changes

- cea8506: honor `expiresAt` on muted word filters; expired filters no longer match
- 5b55365: add the `ProfileBio` display context for a profile's display name and description,
  blurred by forced labels (`!hide`, `!warn`, `!no-unauthenticated`) but not by media labels such as
  `porn`
- 15fe3f2: add `moderateStatus` for moderating account live statuses

### Patch Changes

- a1bbf74: consider mutes on the author of a blocked quote post
- 23559d0: match hashtags against content-targeted muted words, not just tag-targeted ones
- 391ed17: fix an empty or whitespace-only keyword filter matching every post instead of nothing
- 70b6a0c: fix hidden post detection to match quoted posts against their own uri
- 47c17b6: fix label cause `source` to hold the labeler did; it is now null only for self-applied
  labels
- 757b46a: normalize every whitespace gap in a multi-word keyword, not just the first, so phrases
  match regardless of spacing
- 02c845f: apply `temporaryMutes` during profile moderation; the preference previously had no effect

## 4.0.0

### Patch Changes

- Updated dependencies [d64ddf1]
  - @atcute/lexicons@2.0.0
  - @atcute/atproto@4.0.0
  - @atcute/bluesky@4.0.0

## 3.0.1

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/lexicons@1.3.1

## 3.0.0

### Major Changes

- 4729dea: replace enums with plain objects

  exported enums are now `as const` objects with companion type aliases. enum member values are
  unchanged, so runtime behavior is identical. the main type-level difference is that string enums
  are no longer nominal — raw string literals are now assignable where enum types were previously
  required.

## 2.0.4

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [17c6f4a]
- Updated dependencies [b30da0e]
  - @atcute/lexicons@1.2.2

## 2.0.3

### Patch Changes

- c80127b: replace const enums with regular enums

## 2.0.2

### Patch Changes

- Updated dependencies [61b0fd1]
  - @atcute/lexicons@1.0.2

## 2.0.1

### Patch Changes

- Updated dependencies [6abad75]
- Updated dependencies [5310da3]
- Updated dependencies [3125bf6]
- Updated dependencies [5ec9a3c]
- Updated dependencies [69db9c7]
  - @atcute/lexicons@1.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [d02554d]
- Updated dependencies [af85dca]
  - @atcute/bluesky@3.0.0
