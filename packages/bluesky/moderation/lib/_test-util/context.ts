import type { Did } from '@atcute/lexicons';

import {
	type InterpretedLabelDefinition,
	type LabelPreferences,
	type ModerationContext,
	createModerationContext,
	interpretLabelValueDefinition,
	withLabels,
	withRelationships,
} from '../index.ts';

import { FAKE_LABELER_DID } from './mock.ts';

/**
 * creates a context with labels and relationships, where `porn` is hidden and {@link FAKE_LABELER_DID} is
 * subscribed to.
 *
 * @param viewerDid viewer, or undefined for signed out. required, as a default would turn an explicit
 *   undefined back into a signed in viewer
 * @returns moderation context
 */
export const createSubjectContext = (viewerDid: Did | undefined): ModerationContext => {
	return createModerationContext({
		viewerDid,
		features: [
			withLabels({
				preferences: {
					adultContentEnabled: true,
					global: { porn: 'hide' },
					labelers: { [FAKE_LABELER_DID]: {} },
				},
			}),
			withRelationships(),
		],
	});
};

/**
 * creates a context with labels and relationships, where labels can be configured.
 *
 * @param options label preferences merged over adult content enabled and {@link FAKE_LABELER_DID} subscribed,
 *   and custom definitions with the labeler making them
 * @returns moderation context
 */
export const createLabelContext = ({
	preferences,
	definitions = [],
	definedBy = FAKE_LABELER_DID,
}: {
	preferences?: Partial<LabelPreferences>;
	definitions?: InterpretedLabelDefinition[];
	definedBy?: Did;
}): ModerationContext => {
	return createModerationContext({
		viewerDid: 'did:web:self.test',
		features: [
			withLabels({
				preferences: { adultContentEnabled: true, labelers: { [FAKE_LABELER_DID]: {} }, ...preferences },
				definitions: { [definedBy]: Object.fromEntries(definitions.map((def) => [def.identifier, def])) },
			}),
			withRelationships(),
		],
	});
};

/**
 * interprets a custom label definition.
 *
 * @param identifier label identifier
 * @param overrides fields to change from a label that covers content with an alert
 * @returns interpreted label definition
 */
export const labelDefinition = (
	identifier: string,
	overrides: Partial<Parameters<typeof interpretLabelValueDefinition>[0]> = {},
): InterpretedLabelDefinition => {
	return interpretLabelValueDefinition({
		identifier,
		blurs: 'content',
		severity: 'alert',
		locales: [],
		...overrides,
	});
};
