import { type Did, parseCanonicalResourceUri } from '@atcute/lexicons';

import type {
	AccountSubject,
	CauseSink,
	ExternalViewSubject,
	FeedGeneratorSubject,
	Label,
	LabelScope,
	LabelTarget,
	ListSubject,
	ModerationCause,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
	NotificationSubject,
	PostSubject,
	RecordSubject,
	StarterPackSubject,
	StatusSubject,
	SubjectKind,
} from './types.ts';

/** options for {@link createModerationContext} */
export interface CreateModerationContextOptions {
	/** signed-in viewer DID, or undefined when signed out */
	viewerDid?: Did | undefined;
	/** moderation features to enable */
	features: readonly ModerationFeature[];
}

/**
 * composes features into an immutable moderation context
 *
 * @example
 * 	const ctx = createModerationContext({
 * 		viewerDid: 'did:plc:...',
 * 		features: [
 * 			withLabels({ preferences: labelPrefs, definitions: labelDefs }),
 * 			withRelationships(),
 * 			withHiddenPosts(hiddenPosts),
 * 			withKeywordFilters(keywordFilters),
 * 		],
 * 	});
 *
 * @param options viewer DID and features to enable
 * @returns moderation context
 */
export const createModerationContext = ({
	viewerDid,
	features,
}: CreateModerationContextOptions): ModerationContext => {
	return {
		viewerDid,
		features: features.slice(),
	};
};

/**
 * returns a copy of a decision with every cause marked as downgraded
 *
 * downgraded causes still filter lists, but never produce covers or badges. useful when folding an embedded
 * subject's decision into its parent.
 *
 * @param decision causes to downgrade
 * @returns downgraded decision
 */
export const downgradeDecision = (decision: ModerationDecision): ModerationDecision => {
	return decision.map((cause) => (cause.downgraded ? cause : { ...cause, downgraded: true }));
};

// #region internal dispatch helpers

export const extractDidFromUri = (uri: string | undefined): Did | undefined => {
	if (!uri) {
		return undefined;
	}

	try {
		return parseCanonicalResourceUri(uri).repo;
	} catch {
		return undefined;
	}
};

export const createScope = (
	context: ModerationContext,
	subjectKind: SubjectKind,
	owner: AccountSubject | undefined,
	{ isOwnSubject, post }: { isOwnSubject?: boolean | undefined; post?: PostSubject | undefined } = {},
): ModerationScope => {
	const isMe = owner !== undefined && owner.did === context.viewerDid;

	return {
		context,
		subjectKind,
		owner,
		isMe,
		isOwnSubject: isOwnSubject ?? isMe,
		post,
	};
};

export const dispatchLabels = (
	labels: readonly Label[] | undefined,
	target: LabelTarget,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	if (!labels?.length) {
		return;
	}

	const labelScope: LabelScope = { ...scope, target };
	const features = scope.context.features;

	for (let idx = 0, len = features.length; idx < len; idx++) {
		features[idx]!.labels?.(labels, labelScope, sink);
	}
};

export const dispatchAccount = (account: AccountSubject, scope: ModerationScope, sink: CauseSink): void => {
	const features = scope.context.features;

	for (let idx = 0, len = features.length; idx < len; idx++) {
		features[idx]!.account?.(account, scope, sink);
	}

	const labels = account.labels;
	if (!labels?.length) {
		return;
	}

	let accountLabels: Label[] | undefined;
	let profileLabels: Label[] | undefined;

	for (let idx = 0, len = labels.length; idx < len; idx++) {
		const label = labels[idx]!;

		if (label.uri.endsWith('/app.bsky.actor.profile/self')) {
			(profileLabels ??= []).push(label);
		} else {
			(accountLabels ??= []).push(label);
		}
	}

	if (accountLabels) {
		dispatchLabels(accountLabels, 'account', scope, sink);
	}
	if (profileLabels) {
		dispatchLabels(profileLabels, 'profile', scope, sink);
	}
};

type SubjectDispatch =
	| { kind: 'post'; subject: PostSubject }
	| { kind: 'list'; subject: ListSubject }
	| { kind: 'feed-generator'; subject: FeedGeneratorSubject }
	| { kind: 'starter-pack'; subject: StarterPackSubject }
	| { kind: 'notification'; subject: NotificationSubject }
	| { kind: 'external-view'; subject: ExternalViewSubject }
	| { kind: 'status'; subject: StatusSubject }
	| { kind: 'record'; subject: RecordSubject };

type ModerateSubjectOptions = SubjectDispatch & {
	context: ModerationContext;
	labels: readonly Label[] | undefined;
	account?: AccountSubject | undefined;
	ownerDid?: Did | undefined;
	/** post embedding the subject; ownership of the top-level subject follows its author */
	post?: PostSubject | undefined;
};

const invokeSubjectHook = (
	feature: ModerationFeature,
	dispatch: SubjectDispatch,
	scope: ModerationScope,
	sink: CauseSink,
): void => {
	switch (dispatch.kind) {
		case 'post': {
			feature.post?.(dispatch.subject, scope, sink);
			break;
		}
		case 'list': {
			feature.list?.(dispatch.subject, scope, sink);
			break;
		}
		case 'feed-generator': {
			feature.feedGenerator?.(dispatch.subject, scope, sink);
			break;
		}
		case 'starter-pack': {
			feature.starterPack?.(dispatch.subject, scope, sink);
			break;
		}
		case 'notification': {
			feature.notification?.(dispatch.subject, scope, sink);
			break;
		}
		case 'external-view': {
			feature.externalView?.(dispatch.subject, scope, sink);
			break;
		}
		case 'status': {
			feature.status?.(dispatch.subject, scope, sink);
			break;
		}
		case 'record': {
			feature.record?.(dispatch.subject, scope, sink);
			break;
		}
	}
};

export const moderateSubject = (options: ModerateSubjectOptions): ModerationCause[] => {
	const { context, kind, labels, account, ownerDid, post } = options;
	const causes: ModerationCause[] = [];
	const sink: CauseSink = (cause) => {
		causes.push(cause);
	};

	const owner = account ?? (ownerDid !== undefined ? { did: ownerDid } : undefined);
	const scope = createScope(context, kind, owner, {
		isOwnSubject: post !== undefined ? post.author.did === context.viewerDid : undefined,
		post,
	});

	dispatchLabels(labels, 'content', scope, sink);

	const features = context.features;
	for (let idx = 0, len = features.length; idx < len; idx++) {
		invokeSubjectHook(features[idx]!, options, scope, sink);
	}

	if (account !== undefined) {
		dispatchAccount(account, scope, sink);
	}

	return causes;
};

// #endregion
