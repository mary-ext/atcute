import { type DpopProofSigner, sha256Base64Url } from './crypto.ts';
import { extractContentType, hasWwwAuthError } from './http.ts';
import { getDpopNonce, setDpopNonce } from './store.ts';

/** nonces older than this are assumed stale, matching the reference PDS lifetime */
const NONCE_FRESHNESS = 3 * 60 * 1_000;

/** cap on waiting for another request's nonce, one hung request must not block the origin */
const NONCE_GATE_TIMEOUT = 5_000;

const inflight = new Map<string, PromiseWithResolvers<void>>();

let lastAthToken: string | undefined;
let lastAth: string | undefined;

const getAccessTokenHash = async (token: string): Promise<string> => {
	if (token === lastAthToken && lastAth !== undefined) {
		return lastAth;
	}

	const hash = await sha256Base64Url(token);
	lastAthToken = token;
	lastAth = hash;
	return hash;
};

const raceTimeout = async (promise: Promise<void>, ms: number): Promise<void> => {
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		await Promise.race([
			promise,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
};

export type DpopTargetMode = 'auth-server' | 'resource-server';

/**
 * performs a fetch with a DPoP proof header, gating concurrent cold-start requests per origin and retrying
 * once on `use_dpop_nonce` when the body is repeatable.
 *
 * @param sign DPoP proof signing function
 * @param mode whether the target is an authorization server or a resource server
 * @param input fetch URL or Request
 * @param init fetch RequestInit options
 * @returns fetch response
 */
export const dpopFetch = async (
	sign: DpopProofSigner,
	mode: DpopTargetMode,
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> => {
	// constructing a Request consumes a streamed body, leaving nothing to replay on nonce retry
	const hasUnrepeatableBody =
		init?.body instanceof ReadableStream ||
		(input instanceof Request && init?.body == null && input.body !== null);

	const request = new Request(input, init);

	const authorizationHeader = request.headers.get('authorization');
	const ath = authorizationHeader?.startsWith('DPoP ')
		? await getAccessTokenHash(authorizationHeader.slice(5))
		: undefined;

	const { method, url } = request;
	const { origin, pathname } = input instanceof URL ? input : new URL(url);
	const htu = origin + pathname;

	{
		const pending = inflight.get(origin);
		if (pending !== undefined) {
			await raceTimeout(pending.promise, NONCE_GATE_TIMEOUT);
		}
	}

	const cached = getDpopNonce(origin);
	const initNonce = cached?.value || undefined;
	const expiredOrMissing = cached === undefined || Date.now() - cached.updatedAt > NONCE_FRESHNESS;

	let gate: PromiseWithResolvers<void> | undefined;
	if (expiredOrMissing) {
		inflight.set(origin, (gate = Promise.withResolvers()));
	}

	let nextNonce: string | null;
	try {
		const initProof = await sign(method, htu, initNonce, ath);
		request.headers.set('dpop', initProof);

		const initResponse = await fetch(request);

		nextNonce = initResponse.headers.get('dpop-nonce') || null;

		if (nextNonce !== null) {
			// re-stamp an unchanged nonce we had written off as stale, otherwise a long-lived one gates forever
			if (nextNonce !== initNonce || expiredOrMissing) {
				setDpopNonce(origin, nextNonce);
			}
		} else if (initNonce === undefined && expiredOrMissing) {
			// record that this origin omitted a nonce so bursts of requests don't serialize behind fresh gates
			setDpopNonce(origin, '');
		}

		if (nextNonce === null || nextNonce === initNonce) {
			return initResponse;
		}

		if (hasUnrepeatableBody || !(await isUseDpopNonceError(initResponse, mode))) {
			return initResponse;
		}

		await initResponse.body?.cancel();
	} finally {
		if (gate !== undefined) {
			// a later request may have installed its own gate after ours timed out
			if (inflight.get(origin) === gate) {
				inflight.delete(origin);
			}

			gate.resolve();
		}
	}

	const nextProof = await sign(method, htu, nextNonce, ath);
	const nextRequest = new Request(input, init);
	nextRequest.headers.set('dpop', nextProof);

	const retryResponse = await fetch(nextRequest);

	const retryNonce = retryResponse.headers.get('dpop-nonce') || null;
	if (retryNonce !== null && retryNonce !== nextNonce) {
		setDpopNonce(origin, retryNonce);
	}

	return retryResponse;
};

const isUseDpopNonceError = async (response: Response, mode: DpopTargetMode): Promise<boolean> => {
	switch (mode) {
		case 'resource-server': {
			return hasWwwAuthError(response, ['DPoP '], 'use_dpop_nonce');
		}
		case 'auth-server': {
			if (response.status === 400 && extractContentType(response.headers) === 'application/json') {
				try {
					const json = await response.clone().json();
					return typeof json === 'object' && json?.['error'] === 'use_dpop_nonce';
				} catch {
					return false;
				}
			}

			return false;
		}
	}
};
