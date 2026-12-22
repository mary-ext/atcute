# @atcute/bluesky-moderation

Bluesky content moderation and label interpretation.

```sh
npm install @atcute/bluesky-moderation
```

this package evaluates Bluesky subjects and AT Protocol records against composable moderation
features and resolves them into per-surface UI state.

## usage

### creating a context

compose the features your app needs into a `ModerationContext`:

```ts
import {
	createModerationContext,
	interpretHiddenPosts,
	interpretKeywordFilters,
	interpretLabelerDefinitions,
	interpretLabelPreferences,
	withHiddenPosts,
	withKeywordFilters,
	withLabels,
	withRelationships,
	withTemporaryMutes,
} from '@atcute/bluesky-moderation';

const { data: prefs } = await rpc.get('app.bsky.actor.getPreferences', {});
const labelPrefs = interpretLabelPreferences(prefs.preferences, {
	appLabelers: ['did:plc:ar7c4by46qjdydhdevvrndac'],
});

const { data: labelers } = await rpc.get('app.bsky.labeler.getServices', {
	params: { dids: Object.keys(labelPrefs.labelers), detailed: true },
});

const ctx = createModerationContext({
	viewerDid: 'did:plc:...',
	features: [
		withLabels({
			preferences: labelPrefs,
			definitions: interpretLabelerDefinitions(labelers.views),
		}),
		withRelationships(),
		withTemporaryMutes(temporaryMutedDids),
		withHiddenPosts(interpretHiddenPosts(prefs.preferences)),
		withKeywordFilters(interpretKeywordFilters(prefs.preferences)),
	],
});
```

for signed-out views, omit `viewerDid` and include only `withLabels`:

```ts
const signedOut = createModerationContext({
	features: [
		withLabels({
			preferences: {
				adultContentEnabled: false,
				labelers: { 'did:plc:ar7c4by46qjdydhdevvrndac': {} },
			},
		}),
	],
});
```

### moderating subjects

subject helpers return a `ModerationDecision`:

```ts
import {
	moderateExternalView,
	moderateFeedGenerator,
	moderateList,
	moderateNotification,
	moderatePost,
	moderateProfile,
	moderateRecord,
	moderateStarterPack,
	moderateStatus,
} from '@atcute/bluesky-moderation';

moderatePost(post, ctx);
moderateProfile(profile, ctx);
moderateList(list, ctx);
moderateFeedGenerator(feed, ctx);
moderateStarterPack(pack, ctx);
moderateNotification(notification, ctx);
moderateExternalView(externalView, ctx);
moderateStatus(accountWithStatus, ctx);
moderateRecord({ uri, labels, author }, ctx); // ProfileLinkView or any AT Protocol record
```

`moderatePost()` accepts both `PostView` and quoted post `ViewRecord` objects. when moderating a
quoting post, its quoted post's causes are included as downgraded (they filter lists, but do not
cover or badge the quoting post); pass the embedded `ViewRecord` to `moderatePost()` to resolve the
quote card's own covers and badges.

### resolving UI surfaces

resolve a decision for the surface being rendered with `resolveContent()` or `resolveProfile()`:

```ts
import {
	moderatePost,
	resolveContent,
	resolveProfile,
	shouldFilter,
} from '@atcute/bluesky-moderation';

const decision = moderatePost(post, ctx);

// fast feed check without allocating
if (shouldFilter(decision, 'content')) {
	// omit from feed
}

const content = resolveContent(decision, 'list');
const author = resolveProfile(decision, 'list');

// content -> { filters, cover, media, alerts, informs }
// author  -> { filters, cover, media, text, alerts, informs }
```

on profile surfaces, `media` covers the avatar and banner, and `text` covers the display name and
bio. use `isHidden` to check whether a resolved state is filtered or covered with `noOverride`.

### handling covers and labels

each `Cover` carries its priority-sorted `causes` and a `noOverride` reason.

use `getCoverKey()` to reset reveal state when the cover changes, `getBadgeKey()` to key and
deduplicate alert/inform badges (the same label can apply to both an account and its post),
`getCauseKey()` to identify individual causes, and `getLabelStrings()` to pick localized copy for
custom labeler definitions:

```ts
import { getCoverKey, getLabelStrings } from '@atcute/bluesky-moderation';

if (content.cover) {
	const revealKey = getCoverKey(content.cover);

	switch (content.cover.noOverride) {
		case false: {
			// allow viewer to reveal
			break;
		}
		case 'adult': {
			// direct viewer to enable adult content in settings
			break;
		}
		case 'blocked': {
			// direct viewer to unblock
			break;
		}
		case 'forced': {
			// cannot be revealed
			break;
		}
	}

	const primary = content.cover.causes[0];
	if (primary.type === 'label') {
		const strings = getLabelStrings(primary.labelDef, navigator.languages);
	}
}
```

### external embeds and merging covers

`moderatePost` does not evaluate labels on external embed views; moderate them with
`moderateExternalView` and combine covers with `mergeCovers`. pass the embedding post so that
keywords it was already checked for don't cover the card again, and so that cards on the viewer's
own posts are treated as their own:

```ts
import { mergeCovers, moderateExternalView, resolveContent } from '@atcute/bluesky-moderation';

const postMedia = resolveContent(postDecision, 'view').media;
const ext = resolveContent(moderateExternalView(embed.external, ctx, { post }), 'view');

const cardCover = mergeCovers(postMedia, ext.cover, ext.media);
```

### keyword filters on notifications

`withKeywordFilters` leaves notifications alone by default. enable `notifications` to also match the
posts they carry:

```ts
withKeywordFilters(filters, { notifications: true });
```

### custom features

implement `ModerationFeature` and augment `ModerationCauseRegistry` so custom causes can appear:

```ts
import {
	type ModerationCauseBase,
	type ModerationFeature,
	ModerationPriority,
} from '@atcute/bluesky-moderation';
import type { Did, ResourceUri } from '@atcute/lexicons';

interface ReplyHiddenCause extends ModerationCauseBase {
	type: 'reply-hidden';
	subject: ResourceUri;
	source: Did;
}

declare module '@atcute/bluesky-moderation' {
	interface ModerationCauseRegistry {
		'reply-hidden': ReplyHiddenCause;
	}
}

export const withHiddenReplies = (
	rootAuthor: Did,
	uris: ReadonlySet<ResourceUri>,
): ModerationFeature => {
	return {
		post(post, _scope, sink) {
			if (uris.has(post.uri)) {
				sink({
					type: 'reply-hidden',
					subject: post.uri,
					priority: ModerationPriority.Mute,
					source: rootAuthor,
					effects: { content: { filter: true, cover: 'always' } },
					noOverride: false,
					downgraded: false,
				});
			}
		},
	};
};
```

features are responsible for honoring `scope.isOwnSubject` (and `scope.isMe` in `account` hooks)
when a rule should not restrict the viewer's own content.
