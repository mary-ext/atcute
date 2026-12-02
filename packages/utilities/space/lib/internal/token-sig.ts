import { type FoundPublicKey, verifySig, verifySigWithDidKey } from '@atcute/crypto';
import { equals } from '@atcute/uint8array';

import { SpaceTokenError } from '../errors.ts';

/** public signing key accepted by token verification helpers (`did:key` string or parsed `@atcute/crypto` key) */
export type SpaceSigningKey = string | FoundPublicKey;

const sameSigningKey = (a: SpaceSigningKey, b: SpaceSigningKey): boolean => {
	if (typeof a === 'string' || typeof b === 'string') {
		return a === b;
	}

	return a.type === b.type && equals(a.publicKeyBytes, b.publicKeyBytes);
};

const matchesTokenSignature = async (
	key: SpaceSigningKey,
	alg: string,
	signingInput: Uint8Array<ArrayBuffer>,
	signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
	try {
		if (typeof key === 'string') {
			return await verifySigWithDidKey(key, signature, signingInput, { jwtAlg: alg });
		}

		if (key.jwtAlg !== alg) {
			throw new Error(`expected ${alg} as the jwt algorithm, got ${key.jwtAlg}`);
		}

		return await verifySig(key, signature, signingInput);
	} catch (cause) {
		throw new SpaceTokenError(
			`could not verify token signature: ${cause instanceof Error ? cause.message : String(cause)}`,
			'BadJwtSignature',
			{ cause },
		);
	}
};

export const verifyTokenSignatureWithRetry = async <Iss extends string>(
	iss: Iss,
	alg: string,
	signingInput: Uint8Array<ArrayBuffer>,
	signature: Uint8Array<ArrayBuffer>,
	getSigningKey: (iss: Iss, forceRefresh: boolean) => SpaceSigningKey | Promise<SpaceSigningKey>,
): Promise<void> => {
	const key = await getSigningKey(iss, false);
	let firstError: SpaceTokenError | undefined;
	try {
		if (await matchesTokenSignature(key, alg, signingInput, signature)) {
			return;
		}
	} catch (err) {
		if (!(err instanceof SpaceTokenError)) {
			throw err;
		}
		firstError = err;
	}

	// the signing key may have rotated (including across curves) since the cached one was fetched
	const freshKey = await getSigningKey(iss, true);
	if (
		!sameSigningKey(freshKey, key) &&
		(await matchesTokenSignature(freshKey, alg, signingInput, signature))
	) {
		return;
	}

	throw firstError ?? new SpaceTokenError(`invalid token signature`, 'BadJwtSignature');
};
