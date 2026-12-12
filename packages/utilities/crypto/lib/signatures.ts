import { importPublicKey } from './keys.ts';
import { type FoundPublicKey, parseDidKey } from './multibase.ts';
import type { VerifyOptions } from './types.ts';

export const verifySig = async (
	key: FoundPublicKey,
	sig: Uint8Array<ArrayBuffer>,
	data: Uint8Array<ArrayBuffer>,
	opts?: VerifyOptions,
): Promise<boolean> => {
	const keypair = await importPublicKey(key);
	return await keypair.verify(sig, data, opts);
};

export interface VerifyWithDidKeyOptions extends VerifyOptions {
	jwtAlg?: string;
}

export const verifySigWithDidKey = async (
	didKey: string,
	sig: Uint8Array<ArrayBuffer>,
	data: Uint8Array<ArrayBuffer>,
	opts?: VerifyWithDidKeyOptions,
): Promise<boolean> => {
	const found = parseDidKey(didKey);
	if (opts?.jwtAlg && opts.jwtAlg !== found.jwtAlg) {
		throw new Error(`expected ${opts.jwtAlg} as the jwt algorithm, got ${found.jwtAlg}`);
	}

	return await verifySig(found, sig, data, opts);
};
