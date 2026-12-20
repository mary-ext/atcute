import type { ComAtprotoLabelDefs } from '@atcute/atproto';

import { describe, expect, it } from 'vitest';

import * as m from './_test-util/mock.ts';
import { type DecisionSummary, summarizeDecision } from './_test-util/summarize.ts';
import {
	type LabelPreference,
	createModerationContext,
	moderatePost,
	moderateProfile,
	withLabels,
	withRelationships,
} from './index.ts';

interface SuiteUser {
	blocking?: boolean;
	blockingByList?: boolean;
	blockedBy?: boolean;
	muted?: boolean;
	mutedByList?: boolean;
}

interface SuiteConfig {
	authed?: boolean;
	adultContentEnabled?: boolean;
	settings?: Record<string, LabelPreference>;
}

interface BehaviorScenario {
	name: string;
	cfg: keyof typeof CONFIGS;
	subject: 'profile' | 'post';
	author: keyof typeof USERS;
	quoteAuthor?: keyof typeof USERS;
	labels?: {
		post?: string[];
		profile?: string[];
		account?: string[];
		quotedPost?: string[];
		quotedAccount?: string[];
	};
	expected: DecisionSummary;
}

const USERS = {
	self: {},
	alice: {},
	bob: { blocking: true },
	carla: { blockedBy: true },
	dan: { muted: true },
	elise: { mutedByList: true },
	fern: { blocking: true, blockedBy: true },
	georgia: { blockingByList: true },
} satisfies Record<string, SuiteUser>;

const CONFIGS = {
	none: {},
	'adult-disabled': { adultContentEnabled: false },
	'porn-hide': { adultContentEnabled: true, settings: { porn: 'hide' } },
	'porn-warn': { adultContentEnabled: true, settings: { porn: 'warn' } },
	'porn-ignore': { adultContentEnabled: true, settings: { porn: 'ignore' } },
	'logged-out': { authed: false },
} satisfies Record<string, SuiteConfig>;

const buildProfile = (name: keyof typeof USERS, labels: { account?: string[]; profile?: string[] } = {}) => {
	const def: SuiteUser = USERS[name];
	const list: ComAtprotoLabelDefs.Label[] = [];

	for (const val of labels.account ?? []) {
		list.push(m.label({ val, uri: `did:web:${name}.test` }));
	}
	for (const val of labels.profile ?? []) {
		list.push(m.label({ val, uri: `at://did:web:${name}.test/app.bsky.actor.profile/self` }));
	}

	return m.profileView({
		handle: `${name}.test`,
		labels: list,
		viewer: m.actorViewerState({
			muted: Boolean(def.muted || def.mutedByList),
			mutedByList: def.mutedByList ? m.listViewBasic({ name: 'Mute List' }) : undefined,
			blockedBy: Boolean(def.blockedBy),
			blocking:
				def.blocking || def.blockingByList ? 'at://did:web:self.test/app.bsky.graph.block/fake' : undefined,
			blockingByList: def.blockingByList ? m.listViewBasic({ name: 'Block List' }) : undefined,
		}),
	});
};

const buildContext = (cfgName: keyof typeof CONFIGS) => {
	const cfg: SuiteConfig = CONFIGS[cfgName];
	return createModerationContext({
		viewerDid: cfg.authed === false ? undefined : 'did:web:self.test',
		features: [
			withLabels({
				preferences: {
					adultContentEnabled: Boolean(cfg.adultContentEnabled),
					global: cfg.settings,
					labelers: { [m.FAKE_LABELER_DID]: {} },
				},
			}),
			withRelationships(),
		],
	});
};

const ACCOUNT_HIDE: DecisionSummary = {
	content: { filter: true, cover: 'always:forced' },
	profile: { filter: true, cover: 'always:forced', media: 'forced', text: 'forced' },
};

const PROFILE_HIDE: DecisionSummary = {
	profile: { media: 'forced', text: 'forced' },
};

const POST_HIDE: DecisionSummary = {
	content: { filter: true, cover: 'always:forced' },
};

const ACCOUNT_WARN: DecisionSummary = {
	content: { cover: 'always' },
	profile: { cover: 'always', media: true },
};

const PROFILE_WARN: DecisionSummary = {
	profile: { media: true, text: true },
};

const POST_WARN: DecisionSummary = {
	content: { cover: 'always' },
};

const BLOCK_SUMMARY: DecisionSummary = {
	content: { filter: true, cover: 'always:blocked' },
	profile: { filter: true, cover: 'list:blocked', media: 'blocked', badge: { view: 'alert' } },
};

const MUTE_SUMMARY: DecisionSummary = {
	content: { filter: true, cover: 'list', badge: { view: 'inform' } },
	profile: { filter: true, badge: { list: 'inform', view: 'alert' } },
};

const SCENARIOS: BehaviorScenario[] = [
	// imperative !hide
	{
		name: '!hide on account',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!hide'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: '!hide on profile',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['!hide'] },
		expected: PROFILE_HIDE,
	},
	{
		name: '!hide on post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!hide'] },
		expected: POST_HIDE,
	},
	{
		name: '!hide on post author profile',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['!hide'] },
		expected: PROFILE_HIDE,
	},
	{
		name: '!hide on post author account',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { account: ['!hide'] },
		expected: ACCOUNT_HIDE,
	},

	// imperative !warn
	{
		name: '!warn on account',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!warn'] },
		expected: ACCOUNT_WARN,
	},
	{
		name: '!warn on profile',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['!warn'] },
		expected: PROFILE_WARN,
	},
	{
		name: '!warn on post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!warn'] },
		expected: POST_WARN,
	},
	{
		name: '!warn on post author profile',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['!warn'] },
		expected: PROFILE_WARN,
	},
	{
		name: '!warn on post author account',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { account: ['!warn'] },
		expected: ACCOUNT_WARN,
	},

	// !no-unauthenticated when signed out (profile-URI labels are treated as account-level)
	{
		name: '!no-unauthenticated on account when signed out',
		cfg: 'logged-out',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!no-unauthenticated'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: '!no-unauthenticated on profile when signed out',
		cfg: 'logged-out',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['!no-unauthenticated'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: '!no-unauthenticated on post when signed out',
		cfg: 'logged-out',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!no-unauthenticated'] },
		expected: POST_HIDE,
	},
	{
		name: '!no-unauthenticated on post author profile when signed out',
		cfg: 'logged-out',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['!no-unauthenticated'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: '!no-unauthenticated on post author account when signed out',
		cfg: 'logged-out',
		subject: 'post',
		author: 'alice',
		labels: { account: ['!no-unauthenticated'] },
		expected: ACCOUNT_HIDE,
	},

	// !no-unauthenticated when signed in
	{
		name: '!no-unauthenticated on account when signed in',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!no-unauthenticated'] },
		expected: {},
	},
	{
		name: '!no-unauthenticated on profile when signed in',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['!no-unauthenticated'] },
		expected: {},
	},
	{
		name: '!no-unauthenticated on post when signed in',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!no-unauthenticated'] },
		expected: {},
	},
	{
		name: '!no-unauthenticated on post author profile when signed in',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['!no-unauthenticated'] },
		expected: {},
	},
	{
		name: '!no-unauthenticated on post author account when signed in',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		labels: { account: ['!no-unauthenticated'] },
		expected: {},
	},

	// porn (hide / warn / ignore / adult-disabled)
	{
		name: 'porn on account (hide)',
		cfg: 'porn-hide',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { content: { filter: true }, profile: { filter: true, media: true } },
	},
	{
		name: 'porn on profile (hide)',
		cfg: 'porn-hide',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on post (hide)',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		labels: { post: ['porn'] },
		expected: { content: { filter: true, media: true } },
	},
	{
		name: 'porn on post author profile (hide)',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on post author account (hide)',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { content: { filter: true }, profile: { filter: true, media: true } },
	},
	{
		name: 'porn on account (warn)',
		cfg: 'porn-warn',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on profile (warn)',
		cfg: 'porn-warn',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on post (warn)',
		cfg: 'porn-warn',
		subject: 'post',
		author: 'alice',
		labels: { post: ['porn'] },
		expected: { content: { media: true } },
	},
	{
		name: 'porn on post author profile (warn)',
		cfg: 'porn-warn',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on post author account (warn)',
		cfg: 'porn-warn',
		subject: 'post',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { profile: { media: true } },
	},
	{
		name: 'porn on account (ignore)',
		cfg: 'porn-ignore',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: {},
	},
	{
		name: 'porn on profile (ignore)',
		cfg: 'porn-ignore',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: {},
	},
	{
		name: 'porn on post (ignore)',
		cfg: 'porn-ignore',
		subject: 'post',
		author: 'alice',
		labels: { post: ['porn'] },
		expected: {},
	},
	{
		name: 'porn on post author profile (ignore)',
		cfg: 'porn-ignore',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: {},
	},
	{
		name: 'porn on post author account (ignore)',
		cfg: 'porn-ignore',
		subject: 'post',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: {},
	},
	{
		name: 'adult-only label on account when adult content is disabled',
		cfg: 'adult-disabled',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { content: { filter: true }, profile: { filter: true, media: 'adult' } },
	},
	{
		name: 'adult-only label on profile when adult content is disabled',
		cfg: 'adult-disabled',
		subject: 'profile',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: 'adult' } },
	},
	{
		name: 'adult-only label on post when adult content is disabled',
		cfg: 'adult-disabled',
		subject: 'post',
		author: 'alice',
		labels: { post: ['porn'] },
		expected: { content: { filter: true, media: 'adult' } },
	},
	{
		name: 'adult-only label on post author profile when adult content is disabled',
		cfg: 'adult-disabled',
		subject: 'post',
		author: 'alice',
		labels: { profile: ['porn'] },
		expected: { profile: { media: 'adult' } },
	},
	{
		name: 'adult-only label on post author account when adult content is disabled',
		cfg: 'adult-disabled',
		subject: 'post',
		author: 'alice',
		labels: { account: ['porn'] },
		expected: { content: { filter: true }, profile: { filter: true, media: 'adult' } },
	},

	// self-authored subjects relax filter and noOverride
	{
		name: 'self profile with !hide on account',
		cfg: 'none',
		subject: 'profile',
		author: 'self',
		labels: { account: ['!hide'] },
		expected: {
			content: { cover: 'always' },
			profile: { cover: 'always', media: true, text: true },
		},
	},
	{
		name: 'self profile with !hide on profile',
		cfg: 'none',
		subject: 'profile',
		author: 'self',
		labels: { profile: ['!hide'] },
		expected: PROFILE_WARN,
	},
	{
		name: 'self post with !hide on post',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { post: ['!hide'] },
		expected: POST_WARN,
	},
	{
		name: 'self post with !hide on author profile',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { profile: ['!hide'] },
		expected: PROFILE_WARN,
	},
	{
		name: 'self post with !hide on author account',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { account: ['!hide'] },
		expected: {
			content: { cover: 'always' },
			profile: { cover: 'always', media: true, text: true },
		},
	},
	{
		name: 'self post with !warn on post',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { post: ['!warn'] },
		expected: POST_WARN,
	},
	{
		name: 'self post with !warn on author profile',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { profile: ['!warn'] },
		expected: PROFILE_WARN,
	},
	{
		name: 'self post with !warn on author account',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		labels: { account: ['!warn'] },
		expected: ACCOUNT_WARN,
	},
	{
		name: 'self post with porn when adult content is disabled relaxes filter and noOverride',
		cfg: 'adult-disabled',
		subject: 'post',
		author: 'self',
		labels: { post: ['porn'] },
		expected: { content: { media: true } },
	},

	// blocks and mutes
	{
		name: 'blocking user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'bob',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'blocking-by-list user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'georgia',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'blocked-by user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'carla',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'blocking and blocked-by user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'fern',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'post by blocked author',
		cfg: 'none',
		subject: 'post',
		author: 'bob',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'post by author blocking viewer',
		cfg: 'none',
		subject: 'post',
		author: 'carla',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'post by blocking and blocked-by author',
		cfg: 'none',
		subject: 'post',
		author: 'fern',
		expected: BLOCK_SUMMARY,
	},
	{
		name: 'muted user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'dan',
		expected: MUTE_SUMMARY,
	},
	{
		name: 'muted-by-list user profile',
		cfg: 'none',
		subject: 'profile',
		author: 'elise',
		expected: MUTE_SUMMARY,
	},
	{
		name: 'post by muted author',
		cfg: 'none',
		subject: 'post',
		author: 'dan',
		expected: MUTE_SUMMARY,
	},
	{
		name: 'post by muted-by-list author',
		cfg: 'none',
		subject: 'post',
		author: 'elise',
		expected: MUTE_SUMMARY,
	},

	// merging multiple causes
	{
		name: 'merging !hide on account of blocked user',
		cfg: 'none',
		subject: 'profile',
		author: 'bob',
		labels: { account: ['!hide'] },
		expected: {
			content: { filter: true, cover: 'always:forced' },
			profile: {
				filter: true,
				cover: 'always:forced',
				media: 'forced',
				text: 'forced',
				badge: { view: 'alert' },
			},
		},
	},
	{
		name: 'merging !warn on account of blocked user (divergent list vs view cover noOverride)',
		cfg: 'none',
		subject: 'profile',
		author: 'bob',
		labels: { account: ['!warn'] },
		expected: {
			content: { filter: true, cover: 'always:blocked' },
			profile: {
				filter: true,
				cover: { list: 'blocked', view: true },
				media: 'blocked',
				badge: { view: 'alert' },
			},
		},
	},
	{
		name: 'merging !hide and porn on account (hide)',
		cfg: 'porn-hide',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!hide', 'porn'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: 'merging !warn and porn on account (hide)',
		cfg: 'porn-hide',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!warn', 'porn'] },
		expected: {
			content: { filter: true, cover: 'always' },
			profile: { filter: true, cover: 'always', media: true },
		},
	},
	{
		name: 'merging !hide on account and !warn on profile',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!hide'], profile: ['!warn'] },
		expected: ACCOUNT_HIDE,
	},
	{
		name: 'merging !warn on account and !hide on profile',
		cfg: 'none',
		subject: 'profile',
		author: 'alice',
		labels: { account: ['!warn'], profile: ['!hide'] },
		expected: {
			content: { cover: 'always' },
			profile: { cover: 'always', media: 'forced', text: 'forced' },
		},
	},
	{
		name: 'merging !hide on post by blocked user',
		cfg: 'none',
		subject: 'post',
		author: 'bob',
		labels: { post: ['!hide'] },
		expected: {
			content: { filter: true, cover: 'always:forced' },
			profile: { filter: true, cover: 'list:blocked', media: 'blocked', badge: { view: 'alert' } },
		},
	},
	{
		name: 'merging !warn on post by muted user',
		cfg: 'none',
		subject: 'post',
		author: 'dan',
		labels: { post: ['!warn'] },
		expected: {
			content: { filter: true, cover: 'always', badge: { view: 'inform' } },
			profile: { filter: true, badge: { list: 'inform', view: 'alert' } },
		},
	},
	{
		name: 'merging !hide and porn on post (hide)',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!hide', 'porn'] },
		expected: {
			content: { filter: true, cover: 'always:forced', media: true },
		},
	},
	{
		name: 'merging !hide and porn on post (adult-disabled)',
		cfg: 'adult-disabled',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!hide', 'porn'] },
		expected: {
			content: { filter: true, cover: 'always:forced', media: 'adult' },
		},
	},
	{
		name: 'merging !warn and porn on post (hide)',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		labels: { post: ['!warn', 'porn'] },
		expected: {
			content: { filter: true, cover: 'always', media: true },
		},
	},

	// quote posts
	{
		name: 'post quoting muted user filters without covering the outer post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'dan',
		expected: {
			content: { filter: true },
			profile: { filter: true },
		},
	},
	{
		name: 'post quoting blocked user filters without covering the outer post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'bob',
		expected: {
			content: { filter: true },
			profile: { filter: true },
		},
	},
	{
		name: 'post quoting blocked-by user filters without covering the outer post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'carla',
		expected: {
			content: { filter: true },
			profile: { filter: true },
		},
	},
	{
		name: 'post quoting !hide post filters content without covering the outer post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'alice',
		labels: { quotedPost: ['!hide'] },
		expected: {
			content: { filter: true },
		},
	},
	{
		name: 'post quoting !warn post neither filters nor covers the outer post',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'alice',
		labels: { quotedPost: ['!warn'] },
		expected: {},
	},
	{
		name: 'post quoting account-labeled !hide user filters content and profile without covering',
		cfg: 'none',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'alice',
		labels: { quotedAccount: ['!hide'] },
		expected: {
			content: { filter: true },
			profile: { filter: true },
		},
	},
	{
		name: 'viewer own post quoting muted or blocked user is not filtered',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		quoteAuthor: 'bob',
		expected: {},
	},
	{
		name: 'viewer own post quoting !hide post is not filtered',
		cfg: 'none',
		subject: 'post',
		author: 'self',
		quoteAuthor: 'alice',
		labels: { quotedPost: ['!hide'] },
		expected: {},
	},
	{
		name: 'other user quoting viewer own porn (hide) post still filters the outer post',
		cfg: 'porn-hide',
		subject: 'post',
		author: 'alice',
		quoteAuthor: 'self',
		labels: { quotedPost: ['porn'] },
		expected: {
			content: { filter: true },
		},
	},
];

describe('moderation behaviors', () => {
	it.each(SCENARIOS)('$name', (scenario) => {
		const ctx = buildContext(scenario.cfg);
		const labels = scenario.labels ?? {};

		const decision =
			scenario.subject === 'profile'
				? moderateProfile(buildProfile(scenario.author, labels), ctx)
				: (() => {
						const author = buildProfile(scenario.author, labels);
						const quoteAuthor = scenario.quoteAuthor
							? buildProfile(scenario.quoteAuthor, { account: labels.quotedAccount })
							: undefined;

						return moderatePost(
							m.postView({
								record: m.post({ text: 'post text' }),
								author,
								labels: (labels.post ?? []).map((val) =>
									m.label({ val, uri: `at://${author.did}/app.bsky.feed.post/fake` }),
								),
								embed: quoteAuthor
									? m.embedRecordView({
											record: m.post({ text: 'quoted text' }),
											author: quoteAuthor,
											labels: (labels.quotedPost ?? []).map((val) =>
												m.label({ val, uri: `at://${quoteAuthor.did}/app.bsky.feed.post/fake` }),
											),
										})
									: undefined,
							}),
							ctx,
						);
					})();

		expect(summarizeDecision(decision)).toEqual(scenario.expected);
	});
});
