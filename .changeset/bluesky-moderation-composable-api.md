---
'@atcute/bluesky-moderation': major
---

redesign moderation around composable features and structured surfaces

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
