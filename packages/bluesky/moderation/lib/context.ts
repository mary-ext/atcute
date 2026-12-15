import { type Did, isCanonicalResourceUri } from '@atcute/lexicons';

import type {
	AccountSubject,
	CauseSink,
	Label,
	LabelScope,
	LabelTarget,
	ModerationCause,
	ModerationContext,
	ModerationDecision,
	ModerationFeature,
	ModerationScope,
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
 * downgraded causes still filter lists, but never produce covers or badges.
 *
 * @param decision causes to downgrade
 * @returns downgraded decision
 */
export const downgradeDecision = (decision: ModerationDecision): ModerationDecision => {
	return decision.map((cause) => (cause.downgraded ? cause : { ...cause, downgraded: true }));
};

// #region internal dispatch helpers

export const extractDidFromUri = (uri: string | undefined): Did | undefined => {
	if (!isCanonicalResourceUri(uri)) {
		return undefined;
	}

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated as a canonical DID-based AT-URI above
	return uri.slice(5, uri.indexOf('/', 5)) as Did;
};

export const createScope = (
	context: ModerationContext,
	subjectKind: SubjectKind,
	ownerDid: Did | undefined,
	isOwnSubject?: boolean,
): ModerationScope => {
	const isMe = ownerDid !== undefined && ownerDid === context.viewerDid;

	return {
		context,
		subjectKind,
		ownerDid,
		isMe,
		isOwnSubject: isOwnSubject ?? isMe,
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

export const moderateSubject = <T>(
	context: ModerationContext,
	subjectKind: SubjectKind,
	ownerDid: Did | undefined,
	labels: readonly Label[] | undefined,
	account: AccountSubject | undefined,
	subject: T,
	invokeHook: (feature: ModerationFeature, subject: T, scope: ModerationScope, sink: CauseSink) => void,
): ModerationCause[] => {
	const causes: ModerationCause[] = [];
	const sink: CauseSink = (cause) => {
		causes.push(cause);
	};

	const scope = createScope(context, subjectKind, ownerDid);

	dispatchLabels(labels, 'content', scope, sink);

	const features = context.features;
	for (let idx = 0, len = features.length; idx < len; idx++) {
		invokeHook(features[idx]!, subject, scope, sink);
	}

	if (account !== undefined) {
		dispatchAccount(account, scope, sink);
	}

	return causes;
};

// #endregion
