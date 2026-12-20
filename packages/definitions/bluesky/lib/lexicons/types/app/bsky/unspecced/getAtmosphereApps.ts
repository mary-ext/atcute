import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyActorDefs from '../actor/defs.ts';

const _appCardSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereApps#appCard')),
	/**
	 * The app's banner, using its account banner when available.
	 *
	 * @maxLength 4096
	 */
	banner: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 100 */
	category: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 100)]),
	),
	/** @maxLength 4096 */
	description: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	id: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * The app's logo, using its account avatar when available.
	 *
	 * @maxLength 4096
	 */
	logo: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * Hex color (#rrggbb) to show behind the app's avatar.
	 *
	 * @maxLength 4096
	 */
	overlayColor: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * The app's optional Bluesky account profile. Omitted when no profile is configured or the profile is
	 * unavailable.
	 */
	get profile() {
		return /*#__PURE__*/ v.optional(AppBskyActorDefs.profileViewDetailedSchema);
	},
	/** @maxLength 4096 */
	title: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	url: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
});
const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereApps', {
	params: /*#__PURE__*/ v.object({
		/**
		 * Use 'featured' to return up to 10 featured apps in curated order. Other values match the app card's
		 * category exactly. Omit to return all apps.
		 *
		 * @maxLength 100
		 */
		category: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string<'featured' | (string & {})>(), [
				/*#__PURE__*/ v.stringLength(0, 100),
			]),
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** @maxLength 100 */
			get apps() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(appCardSchema), [
					/*#__PURE__*/ v.arrayLength(0, 100),
				]);
			},
		}),
	},
});

type appCard$schematype = typeof _appCardSchema;
type main$schematype = typeof _mainSchema;

export interface appCardSchema extends appCard$schematype {}
export interface mainSchema extends main$schematype {}

export const appCardSchema = _appCardSchema as appCardSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface AppCard extends v.InferInput<typeof appCardSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereApps': mainSchema;
	}
}
