import type { ComAtprotoLabelDefs, ComAtprotoRepoStrongRef } from '@atcute/atproto';
import type {
	AppBskyActorDefs,
	AppBskyEmbedExternal,
	AppBskyEmbedGallery,
	AppBskyEmbedImages,
	AppBskyEmbedRecord,
	AppBskyEmbedRecordWithMedia,
	AppBskyEmbedVideo,
	AppBskyFeedDefs,
	AppBskyFeedPost,
	AppBskyGraphDefs,
	AppBskyNotificationListNotifications,
} from '@atcute/bluesky';
import type { $type, Blob, Did, GenericUri, Handle, ResourceUri } from '@atcute/lexicons';

export const FAKE_CID = 'bafyreiclp443lavogvhj3d2ob2cxbfuscni2k5jk7bebjzg7khl3esabwq';
export const FAKE_TIMESTAMP = '2026-01-01T00:00:00.000Z';
export const FAKE_LABELER_DID: Did = 'did:web:labeler.test';

export const fakeBlob = (mimeType = 'image/jpeg'): Blob => {
	return {
		$type: 'blob',
		ref: { $link: FAKE_CID },
		mimeType,
		size: 1024,
	};
};

export const strongRef = ({ uri }: { uri: ResourceUri }): ComAtprotoRepoStrongRef.Main => {
	return { uri, cid: FAKE_CID };
};

export const post = ({
	text,
	facets,
	tags,
	reply,
	embed,
}: {
	text: string;
	facets?: AppBskyFeedPost.Main['facets'];
	tags?: string[];
	reply?: AppBskyFeedPost.ReplyRef;
	embed?: AppBskyFeedPost.Main['embed'];
}): AppBskyFeedPost.Main => {
	return {
		$type: 'app.bsky.feed.post',
		text,
		facets,
		tags,
		reply,
		embed,
		langs: ['en'],
		createdAt: FAKE_TIMESTAMP,
	};
};

export const postView = ({
	uri,
	record,
	author,
	embed,
	replyCount,
	repostCount,
	likeCount,
	viewer,
	labels,
}: {
	uri?: ResourceUri;
	record: AppBskyFeedPost.Main;
	author: AppBskyActorDefs.ProfileViewBasic;
	embed?: AppBskyFeedDefs.PostView['embed'];
	replyCount?: number;
	repostCount?: number;
	likeCount?: number;
	viewer?: AppBskyFeedDefs.ViewerState;
	labels?: ComAtprotoLabelDefs.Label[];
}): $type.enforce<AppBskyFeedDefs.PostView> => {
	return {
		$type: 'app.bsky.feed.defs#postView',
		uri: uri ?? `at://${author.did}/app.bsky.feed.post/fake`,
		cid: FAKE_CID,
		author,
		record,
		embed,
		replyCount,
		repostCount,
		likeCount,
		indexedAt: FAKE_TIMESTAMP,
		viewer,
		labels,
	};
};

export const embedRecordView = ({
	uri,
	record,
	author,
	embeds,
	labels,
}: {
	uri?: ResourceUri;
	record: AppBskyFeedPost.Main;
	author: AppBskyActorDefs.ProfileViewBasic;
	embeds?: AppBskyEmbedRecord.ViewRecord['embeds'];
	labels?: ComAtprotoLabelDefs.Label[];
}): $type.enforce<AppBskyEmbedRecord.View> => {
	return {
		$type: 'app.bsky.embed.record#view',
		record: {
			$type: 'app.bsky.embed.record#viewRecord',
			uri: uri ?? `at://${author.did}/app.bsky.feed.post/fake`,
			cid: FAKE_CID,
			author,
			value: record,
			embeds,
			labels,
			indexedAt: FAKE_TIMESTAMP,
		},
	};
};

export const embedRecordBlockedView = ({
	uri,
	did,
	viewer,
}: {
	uri?: ResourceUri;
	did: Did;
	viewer?: AppBskyActorDefs.ViewerState;
}): $type.enforce<AppBskyEmbedRecord.View> => {
	return {
		$type: 'app.bsky.embed.record#view',
		record: {
			$type: 'app.bsky.embed.record#viewBlocked',
			uri: uri ?? `at://${did}/app.bsky.feed.post/fake`,
			blocked: true,
			author: {
				$type: 'app.bsky.feed.defs#blockedAuthor',
				did,
				viewer,
			},
		},
	};
};

export const embedRecordDetachedView = ({
	uri,
}: {
	uri: ResourceUri;
}): $type.enforce<AppBskyEmbedRecord.View> => {
	return {
		$type: 'app.bsky.embed.record#view',
		record: {
			$type: 'app.bsky.embed.record#viewDetached',
			uri,
			detached: true,
		},
	};
};

export const embedRecordNotFoundView = ({
	uri,
}: {
	uri: ResourceUri;
}): $type.enforce<AppBskyEmbedRecord.View> => {
	return {
		$type: 'app.bsky.embed.record#view',
		record: {
			$type: 'app.bsky.embed.record#viewNotFound',
			uri,
			notFound: true,
		},
	};
};

export const embedRecordWithMediaView = ({
	record,
	media,
}: {
	record: $type.enforce<AppBskyEmbedRecord.View>;
	media: AppBskyEmbedRecordWithMedia.View['media'];
}): $type.enforce<AppBskyEmbedRecordWithMedia.View> => {
	return {
		$type: 'app.bsky.embed.recordWithMedia#view',
		record,
		media,
	};
};

export const rawExternalEmbed = ({
	uri = 'https://example.com',
	title,
	description = '',
}: {
	uri?: AppBskyEmbedExternal.External['uri'];
	title: string;
	description?: string;
}): $type.enforce<AppBskyEmbedExternal.Main> => {
	return {
		$type: 'app.bsky.embed.external',
		external: {
			uri,
			title,
			description,
		},
	};
};

export const rawImagesEmbed = ({ alts }: { alts: string[] }): $type.enforce<AppBskyEmbedImages.Main> => {
	return {
		$type: 'app.bsky.embed.images',
		images: alts.map((alt) => ({
			image: fakeBlob(),
			alt,
		})),
	};
};

export const rawGalleryEmbed = ({ alts }: { alts: string[] }): $type.enforce<AppBskyEmbedGallery.Main> => {
	return {
		$type: 'app.bsky.embed.gallery',
		items: alts.map((alt) => ({
			$type: 'app.bsky.embed.gallery#image',
			image: fakeBlob(),
			alt,
			aspectRatio: { width: 1, height: 1 },
		})),
	};
};

export const rawVideoEmbed = ({ alt }: { alt?: string }): $type.enforce<AppBskyEmbedVideo.Main> => {
	return {
		$type: 'app.bsky.embed.video',
		video: fakeBlob('video/mp4'),
		alt,
	};
};

export const rawRecordWithMediaEmbed = ({
	uri,
	media,
}: {
	uri: ResourceUri;
	media: AppBskyEmbedRecordWithMedia.Main['media'];
}): $type.enforce<AppBskyEmbedRecordWithMedia.Main> => {
	return {
		$type: 'app.bsky.embed.recordWithMedia',
		record: {
			$type: 'app.bsky.embed.record',
			record: strongRef({ uri }),
		},
		media,
	};
};

export const externalEmbedView = ({
	uri = 'https://example.com',
	title,
	description = '',
	associatedRefs,
	associatedProfiles,
	labels,
}: {
	uri?: AppBskyEmbedExternal.ViewExternal['uri'];
	title: string;
	description?: string;
	associatedRefs?: AppBskyEmbedExternal.ViewExternal['associatedRefs'];
	associatedProfiles?: AppBskyEmbedExternal.ViewExternal['associatedProfiles'];
	labels?: ComAtprotoLabelDefs.Label[];
}): $type.enforce<AppBskyEmbedExternal.View> => {
	return {
		$type: 'app.bsky.embed.external#view',
		external: {
			$type: 'app.bsky.embed.external#viewExternal',
			uri,
			title,
			description,
			associatedRefs,
			associatedProfiles,
			labels,
		},
	};
};

export const imagesEmbedView = ({ alts }: { alts: string[] }): $type.enforce<AppBskyEmbedImages.View> => {
	return {
		$type: 'app.bsky.embed.images#view',
		images: alts.map((alt) => ({
			alt,
			fullsize: 'https://example.com/fullsize.jpg',
			thumb: 'https://example.com/thumb.jpg',
		})),
	};
};

export const galleryEmbedView = ({ alts }: { alts: string[] }): $type.enforce<AppBskyEmbedGallery.View> => {
	return {
		$type: 'app.bsky.embed.gallery#view',
		items: alts.map((alt) => ({
			$type: 'app.bsky.embed.gallery#viewImage',
			alt,
			aspectRatio: { width: 1, height: 1 },
			fullsize: 'https://example.com/fullsize.jpg',
			thumbnail: 'https://example.com/thumbnail.jpg',
		})),
	};
};

export const videoEmbedView = ({ alt }: { alt?: string }): $type.enforce<AppBskyEmbedVideo.View> => {
	return {
		$type: 'app.bsky.embed.video#view',
		cid: FAKE_CID,
		playlist: 'https://example.com/playlist.m3u8',
		alt,
	};
};

export const profileView = ({
	handle,
	displayName,
	viewer,
	labels,
}: {
	handle: Handle;
	displayName?: string;
	viewer?: AppBskyActorDefs.ViewerState;
	labels?: ComAtprotoLabelDefs.Label[];
}): $type.omit<AppBskyActorDefs.ProfileView | AppBskyActorDefs.ProfileViewBasic> => {
	return {
		did: `did:web:${handle}`,
		handle,
		displayName,
		viewer,
		labels,
	};
};

export const actorViewerState = ({
	muted,
	mutedByList,
	blockedBy,
	blocking,
	blockingByList,
	following,
	followedBy,
}: {
	muted?: boolean;
	mutedByList?: AppBskyGraphDefs.ListViewBasic;
	blockedBy?: boolean;
	blocking?: ResourceUri;
	blockingByList?: AppBskyGraphDefs.ListViewBasic;
	following?: ResourceUri;
	followedBy?: ResourceUri;
}): AppBskyActorDefs.ViewerState => {
	return {
		muted,
		mutedByList,
		blockedBy,
		blocking,
		blockingByList,
		following,
		followedBy,
	};
};

export const listViewBasic = ({
	uri = 'at://did:plc:fake/app.bsky.graph.list/fake',
	name,
	labels,
}: {
	uri?: ResourceUri;
	name: string;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyGraphDefs.ListViewBasic => {
	return {
		uri,
		cid: FAKE_CID,
		name,
		purpose: 'app.bsky.graph.defs#modlist',
		labels,
		indexedAt: FAKE_TIMESTAMP,
	};
};

export const listView = ({
	uri,
	creator,
	name,
	description,
	labels,
}: {
	uri?: ResourceUri;
	creator: AppBskyActorDefs.ProfileView;
	name: string;
	description?: string;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyGraphDefs.ListView => {
	return {
		uri: uri ?? `at://${creator.did}/app.bsky.graph.list/fake`,
		cid: FAKE_CID,
		creator,
		name,
		description,
		purpose: 'app.bsky.graph.defs#curatelist',
		labels,
		indexedAt: FAKE_TIMESTAMP,
	};
};

export const feedGeneratorView = ({
	uri,
	creator,
	displayName,
	description,
	labels,
}: {
	uri?: ResourceUri;
	creator: AppBskyActorDefs.ProfileView;
	displayName: string;
	description?: string;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyFeedDefs.GeneratorView => {
	return {
		uri: uri ?? `at://${creator.did}/app.bsky.feed.generator/fake`,
		cid: FAKE_CID,
		did: creator.did,
		creator,
		displayName,
		description,
		labels,
		indexedAt: FAKE_TIMESTAMP,
	};
};

export const starterPackViewBasic = ({
	uri,
	creator,
	name,
	description,
	labels,
}: {
	uri?: ResourceUri;
	creator: AppBskyActorDefs.ProfileViewBasic;
	name: string;
	description?: string;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyGraphDefs.StarterPackViewBasic => {
	return {
		uri: uri ?? `at://${creator.did}/app.bsky.graph.starterpack/fake`,
		cid: FAKE_CID,
		creator,
		record: {
			$type: 'app.bsky.graph.starterpack',
			name,
			description,
			list: `at://${creator.did}/app.bsky.graph.list/fake`,
			createdAt: FAKE_TIMESTAMP,
		},
		labels,
		indexedAt: FAKE_TIMESTAMP,
	};
};

export const starterPackView = ({
	uri,
	creator,
	name,
	description,
	labels,
}: {
	uri?: ResourceUri;
	creator: AppBskyActorDefs.ProfileViewBasic;
	name: string;
	description?: string;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyGraphDefs.StarterPackView => {
	return {
		uri: uri ?? `at://${creator.did}/app.bsky.graph.starterpack/fake`,
		cid: FAKE_CID,
		creator,
		record: {
			$type: 'app.bsky.graph.starterpack',
			name,
			description,
			list: `at://${creator.did}/app.bsky.graph.list/fake`,
			createdAt: FAKE_TIMESTAMP,
		},
		labels,
		indexedAt: FAKE_TIMESTAMP,
	};
};

export const replyNotification = ({
	author,
	record,
	labels,
}: {
	record: AppBskyFeedPost.Main;
	author: AppBskyActorDefs.ProfileView;
	labels?: ComAtprotoLabelDefs.Label[];
}): AppBskyNotificationListNotifications.Notification => {
	return {
		uri: `at://${author.did}/app.bsky.feed.post/fake`,
		cid: FAKE_CID,
		author,
		reason: 'reply',
		reasonSubject: `at://${author.did}/app.bsky.feed.post/fake-parent`,
		record,
		isRead: false,
		indexedAt: FAKE_TIMESTAMP,
		labels,
	};
};

export const label = ({
	val,
	uri,
	src = FAKE_LABELER_DID,
	cts = FAKE_TIMESTAMP,
	exp,
	neg,
}: {
	val: string;
	uri: GenericUri;
	src?: Did;
	cts?: string;
	exp?: string;
	neg?: boolean;
}): ComAtprotoLabelDefs.Label => {
	return {
		src,
		uri,
		val,
		cts,
		exp,
		neg,
	};
};
