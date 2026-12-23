import * as v from 'valibot';

// kept apart from the JWK schemas, as bundlers would otherwise retain all of them for these two

export const PUBLIC_KEY_USAGE = ['verify', 'encrypt', 'wrapKey'] as const;
export const PRIVATE_KEY_USAGE = ['sign', 'decrypt', 'unwrapKey', 'deriveKey', 'deriveBits'] as const;
const KEY_USAGE = [...PRIVATE_KEY_USAGE, ...PUBLIC_KEY_USAGE] as const;

export const keyUsageSchema = v.picklist(KEY_USAGE);

export const publicKeyUsageSchema = v.picklist(PUBLIC_KEY_USAGE);

export type KeyUsage = v.InferOutput<typeof keyUsageSchema>;
