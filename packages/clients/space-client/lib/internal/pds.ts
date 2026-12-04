import type { Did } from '@atcute/lexicons/syntax';

import { SpaceHostResolutionError } from '../errors.ts';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * validates that a resolved `#atproto_pds` endpoint uses `https:` (or `http:` only for loopback hosts) before
 * sending delegation tokens or space credentials to it.
 */
export const assertValidPdsUrl = (pds: string, did: Did): string => {
	let parsed: URL;
	try {
		parsed = new URL(pds);
	} catch (cause) {
		throw new SpaceHostResolutionError(`invalid #atproto_pds endpoint for ${did}: ${pds}`, 'invalid_pds', {
			cause,
		});
	}

	if (parsed.protocol === 'https:') {
		return pds;
	}

	if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) {
		return pds;
	}

	throw new SpaceHostResolutionError(
		`unsafe #atproto_pds endpoint for ${did}: expected https: (got ${parsed.protocol})`,
		'invalid_pds',
	);
};
