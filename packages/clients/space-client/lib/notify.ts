import { ComAtprotoSpaceConfirmRegistration, ComAtprotoSpaceNotifySpaceUpdate } from '@atcute/atproto';
import * as CBOR from '@atcute/cbor';
import { type Did, type SpaceRef, type Tid, isSpaceRef } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8, timingSafeEquals } from '@atcute/uint8array';

/** returns the notification token registered for `space`, or nullish if unregistered */
export type NotifyTokenProvider = (
	space: SpaceRef,
) => string | null | undefined | Promise<string | null | undefined>;

// #region stateless notify token provider

const HMAC_SHA256: HmacImportParams = { name: 'HMAC', hash: 'SHA-256' };
const NOTIFY_TOKEN_PREFIX = 'atproto-space-notify:';

const normalizeSecret = (secret: string | Uint8Array): Uint8Array<ArrayBuffer> => {
	if (typeof secret === 'string') {
		if (secret.length === 0) {
			throw new TypeError(`notify token secret must not be empty`);
		}
		return encodeUtf8(secret);
	}

	if (secret.byteLength === 0) {
		throw new TypeError(`notify token secret must not be empty`);
	}

	return secret.slice();
};

/**
 * creates a stateless per-space notification token provider using HMAC-SHA-256.
 *
 * use at least 32 bytes of random entropy for `secret`.
 *
 * @param secret application secret
 * @returns function deriving the notification token for a space ref
 * @throws {TypeError} if `secret` is empty (or, when invoked, if `space` is invalid)
 */
export const createHmacNotifyTokenProvider = (
	secret: string | Uint8Array,
): ((space: SpaceRef) => Promise<string>) => {
	const raw = normalizeSecret(secret);
	let key: Promise<CryptoKey> | undefined;

	return async (space) => {
		if (!isSpaceRef(space)) {
			throw new TypeError(`invalid space ref: ${space}`);
		}

		if (key === undefined) {
			key = crypto.subtle.importKey('raw', raw, HMAC_SHA256, false, ['sign']);
		}

		// unpadded base64url HMAC-SHA256(secret, "atproto-space-notify:" + space) (43 chars)
		const mac = await crypto.subtle.sign('HMAC', await key, encodeUtf8(`${NOTIFY_TOKEN_PREFIX}${space}`));
		return toBase64Url(new Uint8Array(mac));
	};
};

// #endregion

// #region verifier

/** failure reason returned by {@link SpaceNotifyVerifier} */
export type SpaceNotifyVerifyFailureReason = 'invalid_input' | 'unknown_space' | 'invalid_token';

/** result returned by {@link SpaceNotifyVerifier} */
export type SpaceNotifyVerifyResult<T> =
	| {
			readonly ok: true;
			/** verified payload */
			readonly value: T;
	  }
	| {
			readonly ok: false;
			/** failure reason */
			readonly reason: SpaceNotifyVerifyFailureReason;
			/** error detail */
			readonly message: string;
	  };

/** verified `com.atproto.space.confirmRegistration` payload */
export interface ConfirmedSpaceRegistration {
	/** space ref */
	readonly space: SpaceRef;
	/** challenge string to echo in the response */
	readonly challenge: string;
}

/** decoded `com.atproto.space.notifySpaceUpdate` event */
export type SpaceNotifyEvent =
	| {
			readonly type: 'repo_write';
			/** space ref */
			readonly space: SpaceRef;
			/** writer DID */
			readonly repo: Did;
			/** writer's latest repo revision */
			readonly repoRev: Tid;
			/** 32-byte `LtHash` digest */
			readonly data: Uint8Array;
			/** space revision */
			readonly spaceRev: Tid;
			/** preceding space revision, omitted on the first update */
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'repo_removed';
			/** space ref */
			readonly space: SpaceRef;
			/** removed writer DID */
			readonly repo: Did;
			/** space revision */
			readonly spaceRev: Tid;
			/** preceding space revision, omitted on the first update */
			readonly prevSpaceRev?: Tid;
	  }
	| {
			readonly type: 'registration_expired';
			/** space ref */
			readonly space: SpaceRef;
			/** space revision */
			readonly spaceRev: Tid;
	  }
	| {
			readonly type: 'space_deleted';
			/** deleted space ref */
			readonly space: SpaceRef;
	  };

/** options for {@link SpaceNotifyVerifier} */
export interface SpaceNotifyVerifierOptions {
	/** returns the notification token registered for `space`, or nullish if unregistered */
	readonly getToken: NotifyTokenProvider;
}

/** verifies inbound `confirmRegistration` and `notifySpaceUpdate` webhook payloads */
export class SpaceNotifyVerifier {
	readonly #getToken: NotifyTokenProvider;

	/**
	 * creates a notification verifier
	 *
	 * @param options verifier options
	 */
	constructor(options: SpaceNotifyVerifierOptions) {
		this.#getToken = options.getToken;
	}

	/**
	 * verifies a `com.atproto.space.confirmRegistration` body
	 *
	 * @param input parsed JSON body
	 * @returns verified challenge, or a failure result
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
	 * verifies and decodes a `com.atproto.space.notifySpaceUpdate` body
	 *
	 * @param input parsed JSON body
	 * @returns decoded event, or a failure result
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

// #endregion
