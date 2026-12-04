import { ComAtprotoSpaceConfirmRegistration, ComAtprotoSpaceNotifySpaceUpdate } from '@atcute/atproto';
import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import { encodeUtf8, timingSafeEquals } from '@atcute/uint8array';

/** failure reason returned by {@link SpaceNotifyVerifier} */
export type SpaceNotifyVerifyFailureReason = 'invalid_input' | 'unknown_space' | 'invalid_token';

/** result returned by {@link SpaceNotifyVerifier} methods */
export type SpaceNotifyVerifyResult<T> =
	| {
			readonly ok: true;
			/** verified payload */
			readonly value: T;
	  }
	| {
			readonly ok: false;
			/** failure classification */
			readonly reason: SpaceNotifyVerifyFailureReason;
			/** error detail */
			readonly message: string;
	  };

/** verified `com.atproto.space.confirmRegistration` payload */
export interface ConfirmedSpaceRegistration {
	/** space ref being confirmed */
	readonly space: SpaceRef;
	/** challenge string to echo back in the response */
	readonly challenge: string;
}

/** decoded event from a verified `com.atproto.space.notifySpaceUpdate` notification */
export type SpaceNotifyEvent =
	| {
			readonly type: 'repo_write';
			/** space ref */
			readonly space: SpaceRef;
			/** writer DID */
			readonly repo: Did;
			/** writer's latest repo revision */
			readonly repoRev: Tid;
			/** 32-byte SHA-256 digest of the repo's `LtHash` state */
			readonly data: Uint8Array;
			/** space revision at which this update was sequenced */
			readonly spaceRev: Tid;
			/** immediately preceding space revision, omitted on the space's first update */
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'repo_removed';
			/** space ref */
			readonly space: SpaceRef;
			/** removed writer DID */
			readonly repo: Did;
			/** space revision at which this removal was sequenced */
			readonly spaceRev: Tid;
			/** immediately preceding space revision, omitted on the space's first update */
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'registration_expired';
			/** space ref */
			readonly space: SpaceRef;
			/** space revision when expiry was sent */
			readonly spaceRev: Tid;
	  }
	| {
			readonly type: 'space_deleted';
			/** deleted space ref; confirm via `authorizeSpaceSync` before dropping local data */
			readonly space: SpaceRef;
	  };

/** options for constructing a {@link SpaceNotifyVerifier} */
export interface SpaceNotifyVerifierOptions {
	/** returns the notification token registered for `space`, or `null`/`undefined` if unregistered */
	readonly getToken: (space: SpaceRef) => string | null | undefined | Promise<string | null | undefined>;
}

/**
 * verifies inbound `com.atproto.space.confirmRegistration` and `com.atproto.space.notifySpaceUpdate` webhook
 * bodies against their lexicon schemas and compares tokens in constant time.
 */
export class SpaceNotifyVerifier {
	readonly #getToken: SpaceNotifyVerifierOptions['getToken'];

	/**
	 * creates a new `SpaceNotifyVerifier`.
	 *
	 * @param options verifier options
	 */
	constructor(options: SpaceNotifyVerifierOptions) {
		this.#getToken = options.getToken;
	}

	/**
	 * validates and authenticates an inbound `com.atproto.space.confirmRegistration` body.
	 *
	 * @param input parsed JSON request body
	 * @returns verified registration challenge, or a typed failure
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
	 * validates, authenticates, and decodes an inbound `com.atproto.space.notifySpaceUpdate` body.
	 *
	 * @param input parsed JSON request body
	 * @returns decoded {@link SpaceNotifyEvent}, or a typed failure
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
