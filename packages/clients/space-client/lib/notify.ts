import { ComAtprotoSpaceConfirmRegistration, ComAtprotoSpaceNotifySpaceUpdate } from '@atcute/atproto';
import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import { encodeUtf8, timingSafeEquals } from '@atcute/uint8array';

/** failure reason returned by {@link SpaceNotifyVerifier} */
export type SpaceNotifyVerifyFailureReason = 'invalid_input' | 'unknown_space' | 'invalid_token';

/** result returned by {@link SpaceNotifyVerifier} methods */
export type SpaceNotifyVerifyResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly reason: SpaceNotifyVerifyFailureReason; readonly message: string };

/** verified `com.atproto.space.confirmRegistration` payload */
export interface ConfirmedSpaceRegistration {
	readonly space: SpaceRef;
	readonly challenge: string;
}

/** decoded event from a verified `com.atproto.space.notifySpaceUpdate` notification */
export type SpaceNotifyEvent =
	| {
			readonly type: 'repo_write';
			readonly space: SpaceRef;
			readonly repo: Did;
			readonly repoRev: Tid;
			readonly data: Uint8Array;
			readonly spaceRev: Tid;
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'repo_removed';
			readonly space: SpaceRef;
			readonly repo: Did;
			readonly spaceRev: Tid;
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'registration_expired';
			readonly space: SpaceRef;
			readonly spaceRev: Tid;
	  }
	| {
			readonly type: 'space_deleted';
			readonly space: SpaceRef;
	  };

/** options for constructing a {@link SpaceNotifyVerifier} */
export interface SpaceNotifyVerifierOptions {
	/**
	 * looks up the opaque notification token previously registered for `space` via `authorizeSpaceSync`. return
	 * `null` or `undefined` if no registration exists for `space`.
	 */
	readonly getToken: (space: SpaceRef) => string | null | undefined | Promise<string | null | undefined>;
}

/**
 * protocol-level verifier for inbound `com.atproto.space.confirmRegistration` and
 * `com.atproto.space.notifySpaceUpdate` webhook payloads sent by space hosts.
 *
 * validates payloads against their lexicon schemas, compares the body `token` in constant time, and decodes
 * notification updates into a discriminated {@link SpaceNotifyEvent} union without owning HTTP routing or
 * status codes.
 */
export class SpaceNotifyVerifier {
	readonly #getToken: SpaceNotifyVerifierOptions['getToken'];

	/**
	 * creates a new `SpaceNotifyVerifier`.
	 *
	 * @param options verifier configuration including the token lookup callback
	 */
	constructor(options: SpaceNotifyVerifierOptions) {
		this.#getToken = options.getToken;
	}

	/**
	 * validates and authenticates an inbound `com.atproto.space.confirmRegistration` request body.
	 *
	 * @param input parsed JSON request body
	 * @returns verified `{ space, challenge }` on success, or a typed failure result
	 */
	async confirmRegistration(input: unknown): Promise<SpaceNotifyVerifyResult<ConfirmedSpaceRegistration>> {
		const parsed = v.safeParse(ComAtprotoSpaceConfirmRegistration.mainSchema.input.schema, input);
		if (!parsed.ok) {
			return { ok: false, reason: 'invalid_input', message: parsed.message };
		}

		const { space, token, challenge } = parsed.value;
		const check = await this.#verifyToken(space, token);
		if (!check.ok) {
			return check;
		}

		return {
			ok: true,
			value: { space, challenge },
		};
	}

	/**
	 * validates, authenticates, and decodes an inbound `com.atproto.space.notifySpaceUpdate` request body.
	 *
	 * @param input parsed JSON request body
	 * @returns decoded {@link SpaceNotifyEvent} on success, or a typed failure result
	 */
	async verifyUpdate(input: unknown): Promise<SpaceNotifyVerifyResult<SpaceNotifyEvent>> {
		const parsed = v.safeParse(ComAtprotoSpaceNotifySpaceUpdate.mainSchema.input.schema, input);
		if (!parsed.ok) {
			return { ok: false, reason: 'invalid_input', message: parsed.message };
		}

		const { space, token, update } = parsed.value;
		const tokenCheck = await this.#verifyToken(space, token);
		if (!tokenCheck.ok) {
			return tokenCheck;
		}

		switch (update.$type) {
			case 'com.atproto.space.defs#repoWrite': {
				return {
					ok: true,
					value: {
						type: 'repo_write',
						space,
						repo: update.repo,
						repoRev: update.repoRev,
						data: CBOR.fromBytes(update.data),
						spaceRev: update.spaceRev,
						prevSpaceRev: update.prevSpaceRev,
					},
				};
			}
			case 'com.atproto.space.defs#repoRemoved': {
				return {
					ok: true,
					value: {
						type: 'repo_removed',
						space,
						repo: update.repo,
						spaceRev: update.spaceRev,
						prevSpaceRev: update.prevSpaceRev,
					},
				};
			}
			case 'com.atproto.space.notifySpaceUpdate#registrationExpired': {
				return {
					ok: true,
					value: {
						type: 'registration_expired',
						space,
						spaceRev: update.spaceRev,
					},
				};
			}
			case 'com.atproto.space.notifySpaceUpdate#spaceDeleted': {
				return {
					ok: true,
					value: {
						type: 'space_deleted',
						space,
					},
				};
			}
			default: {
				return {
					ok: false,
					reason: 'invalid_input',
					message: `unsupported space update type`,
				};
			}
		}
	}

	async #verifyToken(
		space: SpaceRef,
		receivedToken: string,
	): Promise<
		| { readonly ok: true }
		| { readonly ok: false; readonly reason: 'unknown_space' | 'invalid_token'; readonly message: string }
	> {
		const expectedToken = await this.#getToken(space);
		if (expectedToken === null || expectedToken === undefined) {
			return { ok: false, reason: 'unknown_space', message: `no registration for ${space}` };
		}

		if (!timingSafeEquals(encodeUtf8(receivedToken), encodeUtf8(expectedToken))) {
			return { ok: false, reason: 'invalid_token', message: `invalid notification token` };
		}

		return { ok: true };
	}
}
