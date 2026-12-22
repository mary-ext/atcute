import type { PrivateKey } from '@atcute/crypto';
import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8 } from '@atcute/uint8array';

export type Claims = Record<string, unknown>;

/** signs a JWT without validating what goes into it. setting a header to undefined leaves it out */
export const signJwt = async (
	keypair: PrivateKey,
	{ header, payload }: { header: Claims; payload: Claims },
): Promise<string> => {
	const signingInput = [{ alg: keypair.jwtAlg, kid: '#atproto', ...header }, payload]
		.map((part) => toBase64Url(encodeUtf8(JSON.stringify(part))))
		.join('.');

	return `${signingInput}.${toBase64Url(await keypair.sign(encodeUtf8(signingInput)))}`;
};
