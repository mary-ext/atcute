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

interface ScenarioLabels {
	post?: string[];
	profile?: string[];
	account?: string[];
	quotedPost?: string[];
	quotedAccount?: string[];
}

interface Scenario {
	name: string;
	subject: 'profile' | 'post';
	/** defaults to `none` */
	cfg?: keyof typeof CONFIGS;
	/** defaults to `alice`, who has no relationship to the viewer */
	author?: keyof typeof USERS;
	quoteAuthor?: keyof typeof USERS;
	labels?: ScenarioLabels;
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

const QUOTE_FILTER: DecisionSummary = {
	content: { filter: true },
	profile: { filter: true },
};

const postLabels = (did: string, vals: string[] = []) => {
	return vals.map((val) => m.label({ val, uri: `at://${did}/app.bsky.feed.post/fake` }));
};

const runScenario = ({
	subject,
	cfg = 'none',
	author: authorName = 'alice',
	quoteAuthor: quoteAuthorName,
	labels = {},
}: Omit<Scenario, 'name' | 'expected'>): DecisionSummary => {
	const ctx = buildContext(cfg);
	const author = buildProfile(authorName, labels);

	if (subject === 'profile') {
		return summarizeDecision(moderateProfile(author, ctx));
	}

	let embed: ReturnType<typeof m.embedRecordView> | undefined;
	if (quoteAuthorName !== undefined) {
		const quoteAuthor = buildProfile(quoteAuthorName, { account: labels.quotedAccount });

		embed = m.embedRecordView({
			record: m.post({ text: 'quoted text' }),
			author: quoteAuthor,
			labels: postLabels(quoteAuthor.did, labels.quotedPost),
		});
	}

	const post = m.postView({
		record: m.post({ text: 'post text' }),
		author,
		labels: postLabels(author.did, labels.post),
		embed,
	});

	return summarizeDecision(moderatePost(post, ctx));
};

const scenarios = (rows: Scenario[]): void => {
	it.each(rows)('$name', ({ expected, ...scenario }) => {
		expect(runScenario(scenario)).toEqual(expected);
	});
};

// labels on an account or profile have the same effect on the profile itself as on the posts of its author
describe('labels by placement', () => {
	const PORN_HIDE: DecisionSummary = { content: { filter: true }, profile: { filter: true, media: true } };
	const PORN_ADULT: DecisionSummary = {
		content: { filter: true },
		profile: { filter: true, media: 'adult' },
	};
	const PROFILE_MEDIA: DecisionSummary = { profile: { media: true } };

	// viewers can always reveal their own content, and never have it filtered
	const OWN_ACCOUNT_HIDE: DecisionSummary = {
		content: { cover: 'always' },
		profile: { cover: 'always', media: true, text: true },
	};

	interface PlacementRow {
		label: string;
		cfg: keyof typeof CONFIGS;
		author: keyof typeof USERS;
		account: DecisionSummary;
		profile: DecisionSummary;
		post: DecisionSummary;
	}

	// prettier-ignore
	const rows: PlacementRow[] = [
		{ label: '!hide', cfg: 'none', author: 'alice', account: ACCOUNT_HIDE, profile: PROFILE_HIDE, post: POST_HIDE },
		{ label: '!warn', cfg: 'none', author: 'alice', account: ACCOUNT_WARN, profile: PROFILE_WARN, post: POST_WARN },

		// on a profile, this label applies to the entire account
		{ label: '!no-unauthenticated', cfg: 'logged-out', author: 'alice', account: ACCOUNT_HIDE, profile: ACCOUNT_HIDE, post: POST_HIDE },
		{ label: '!no-unauthenticated', cfg: 'none', author: 'alice', account: {}, profile: {}, post: {} },

		{ label: 'porn', cfg: 'porn-hide', author: 'alice', account: PORN_HIDE, profile: PROFILE_MEDIA, post: { content: { filter: true, media: true } } },
		{ label: 'porn', cfg: 'porn-warn', author: 'alice', account: PROFILE_MEDIA, profile: PROFILE_MEDIA, post: { content: { media: true } } },
		{ label: 'porn', cfg: 'porn-ignore', author: 'alice', account: {}, profile: {}, post: {} },
		{ label: 'porn', cfg: 'adult-disabled', author: 'alice', account: PORN_ADULT, profile: { profile: { media: 'adult' } }, post: { content: { filter: true, media: 'adult' } } },

		{ label: '!hide', cfg: 'none', author: 'self', account: OWN_ACCOUNT_HIDE, profile: PROFILE_WARN, post: POST_WARN },
		{ label: '!warn', cfg: 'none', author: 'self', account: ACCOUNT_WARN, profile: PROFILE_WARN, post: POST_WARN },
		{ label: 'porn', cfg: 'adult-disabled', author: 'self', account: PROFILE_MEDIA, profile: PROFILE_MEDIA, post: { content: { media: true } } },
	];

	const placements = [
		{ subject: 'profile', on: 'account' },
		{ subject: 'profile', on: 'profile' },
		{ subject: 'post', on: 'post' },
		{ subject: 'post', on: 'account' },
		{ subject: 'post', on: 'profile' },
	] as const;

	scenarios(
		rows.flatMap(({ label, cfg, author, ...expected }) => {
			return placements.map(({ subject, on }) => ({
				name: `${label} on the ${on} of ${author}, as a ${subject} (${cfg})`,
				subject,
				cfg,
				author,
				labels: { [on]: [label] },
				expected: expected[on],
			}));
		}),
	);
});

describe('blocks and mutes', () => {
	it.each<[author: keyof typeof USERS, expected: DecisionSummary]>([
		['bob', BLOCK_SUMMARY],
		['georgia', BLOCK_SUMMARY],
		['carla', BLOCK_SUMMARY],
		['fern', BLOCK_SUMMARY],
		['dan', MUTE_SUMMARY],
		['elise', MUTE_SUMMARY],
	])('covers the profile and posts of %s', (author, expected) => {
		expect(runScenario({ subject: 'profile', author })).toEqual(expected);
		expect(runScenario({ subject: 'post', author })).toEqual(expected);
	});
});

describe('merging', () => {
	scenarios([
		{
			name: '!hide on account of blocked user',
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
			name: '!warn on account of blocked user (divergent list vs view cover noOverride)',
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
			name: '!hide and porn on account (hide)',
			cfg: 'porn-hide',
			subject: 'profile',
			labels: { account: ['!hide', 'porn'] },
			expected: ACCOUNT_HIDE,
		},
		{
			name: '!warn and porn on account (hide)',
			cfg: 'porn-hide',
			subject: 'profile',
			labels: { account: ['!warn', 'porn'] },
			expected: {
				content: { filter: true, cover: 'always' },
				profile: { filter: true, cover: 'always', media: true },
			},
		},
		{
			name: '!hide on account and !warn on profile',
			subject: 'profile',
			labels: { account: ['!hide'], profile: ['!warn'] },
			expected: ACCOUNT_HIDE,
		},
		{
			name: '!warn on account and !hide on profile',
			subject: 'profile',
			labels: { account: ['!warn'], profile: ['!hide'] },
			expected: {
				content: { cover: 'always' },
				profile: { cover: 'always', media: 'forced', text: 'forced' },
			},
		},
		{
			name: '!hide on post by blocked user',
			subject: 'post',
			author: 'bob',
			labels: { post: ['!hide'] },
			expected: {
				content: { filter: true, cover: 'always:forced' },
				profile: { filter: true, cover: 'list:blocked', media: 'blocked', badge: { view: 'alert' } },
			},
		},
		{
			name: '!warn on post by muted user',
			subject: 'post',
			author: 'dan',
			labels: { post: ['!warn'] },
			expected: {
				content: { filter: true, cover: 'always', badge: { view: 'inform' } },
				profile: { filter: true, badge: { list: 'inform', view: 'alert' } },
			},
		},
		{
			name: '!hide and porn on post (hide)',
			cfg: 'porn-hide',
			subject: 'post',
			labels: { post: ['!hide', 'porn'] },
			expected: {
				content: { filter: true, cover: 'always:forced', media: true },
			},
		},
		{
			name: '!hide and porn on post (adult-disabled)',
			cfg: 'adult-disabled',
			subject: 'post',
			labels: { post: ['!hide', 'porn'] },
			expected: {
				content: { filter: true, cover: 'always:forced', media: 'adult' },
			},
		},
		{
			name: '!warn and porn on post (hide)',
			cfg: 'porn-hide',
			subject: 'post',
			labels: { post: ['!warn', 'porn'] },
			expected: {
				content: { filter: true, cover: 'always', media: true },
			},
		},
	]);
});

describe('quote posts', () => {
	scenarios([
		{
			name: 'post quoting muted user filters without covering the outer post',
			subject: 'post',
			quoteAuthor: 'dan',
			expected: QUOTE_FILTER,
		},
		{
			name: 'post quoting blocked user filters without covering the outer post',
			subject: 'post',
			quoteAuthor: 'bob',
			expected: QUOTE_FILTER,
		},
		{
			name: 'post quoting blocked-by user filters without covering the outer post',
			subject: 'post',
			quoteAuthor: 'carla',
			expected: QUOTE_FILTER,
		},
		{
			name: 'post quoting !hide post filters content without covering the outer post',
			subject: 'post',
			quoteAuthor: 'alice',
			labels: { quotedPost: ['!hide'] },
			expected: {
				content: { filter: true },
			},
		},
		{
			name: 'post quoting !warn post neither filters nor covers the outer post',
			subject: 'post',
			quoteAuthor: 'alice',
			labels: { quotedPost: ['!warn'] },
			expected: {},
		},
		{
			name: 'post quoting account-labeled !hide user filters content and profile without covering',
			subject: 'post',
			quoteAuthor: 'alice',
			labels: { quotedAccount: ['!hide'] },
			expected: QUOTE_FILTER,
		},
		{
			name: 'viewer own post quoting muted or blocked user is not filtered',
			subject: 'post',
			author: 'self',
			quoteAuthor: 'bob',
			expected: {},
		},
		{
			name: 'viewer own post quoting !hide post is not filtered',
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
			quoteAuthor: 'self',
			labels: { quotedPost: ['porn'] },
			expected: {
				content: { filter: true },
			},
		},
	]);
});
