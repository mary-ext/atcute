import { type AppBskyActorDefs, unwrapRecordEmbed } from '@atcute/bluesky';
import type { ResourceUri } from '@atcute/lexicons';

import {
	type ModerationFeature,
	ModerationPriority,
	type PostSubject,
	type SurfaceEffects,
} from '../types.ts';

const HIDE_EFFECTS: SurfaceEffects = {
	content: { filter: true, cover: 'always' },
	profile: { filter: true },
};

const findHiddenUri = (post: PostSubject, hidden: ReadonlySet<string>): ResourceUri | undefined => {
	if (hidden.has(post.uri)) {
		return post.uri;
	}

	const record = unwrapRecordEmbed(post.embed);
	if (!record) {
		return undefined;
	}

	switch (record.$type) {
		case 'app.bsky.embed.record#viewBlocked':
		case 'app.bsky.embed.record#viewDetached':
		case 'app.bsky.embed.record#viewNotFound':
		case 'app.bsky.embed.record#viewRecord': {
			return hidden.has(record.uri) ? record.uri : undefined;
		}
	}

	return undefined;
};

/**
 * hides posts the viewer chose to hide, along with posts quoting them
 *
 * @param uris hidden post URIs
 * @returns hidden posts moderation feature
 */
export const withHiddenPosts = (uris: Iterable<ResourceUri>): ModerationFeature => {
	const hidden: ReadonlySet<string> = uris instanceof Set ? uris : new Set(uris);
	if (hidden.size === 0) {
		return {};
	}

	return {
		post(post, _scope, sink) {
			const matchedUri = findHiddenUri(post, hidden);
			if (matchedUri !== undefined) {
				sink({
					type: 'hidden',
					subject: matchedUri,
					priority: ModerationPriority.Mute,
					effects: HIDE_EFFECTS,
					noOverride: false,
					downgraded: false,
				});
			}
		},
	};
};

/**
 * reads hidden post URIs from `app.bsky.actor.getPreferences`
 *
 * @param preferences raw preferences array
 * @returns hidden post URIs
 */
export const interpretHiddenPosts = (preferences: AppBskyActorDefs.Preferences): ResourceUri[] => {
	for (const pref of preferences) {
		if (pref.$type === 'app.bsky.actor.defs#hiddenPostsPref') {
			return pref.items.slice();
		}
	}

	return [];
};
