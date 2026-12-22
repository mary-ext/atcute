import { P256PrivateKeyExportable } from '@atcute/crypto';
import type { SpaceRef } from '@atcute/lexicons/syntax';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTHORITY, OTHER_SPACE, SPACE, createGate } from './_test-util/authority.ts';
import {
	type SpaceCredential,
	SpaceCredentialKeepalive,
	type SpaceCredentialKeepaliveOptions,
	type SpaceCredentialResolver,
} from './credentials.ts';
import { SpaceAccessDeniedError, SpaceDeletedError, SpaceSuspendedError } from './errors.ts';

const THIRD_SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/third`;
const RENEW_AFTER = 540_000;

type Resolve = SpaceCredentialResolver['resolve'];

let key: Pick<SpaceCredential, 'keypair' | 'keyId'>;

beforeAll(async () => {
	const keypair = await P256PrivateKeyExportable.createKeypair();
	key = { keypair, keyId: await keypair.exportPublicKey('did') };
});

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

const createCredential = (space: SpaceRef, token: string): SpaceCredential => {
	const issuedAt = Date.now();
	return {
		...key,
		token,
		space,
		issuedAt,
		expiresAt: issuedAt + 600_000,
		renewAt: issuedAt + RENEW_AFTER,
	};
};

const setup = (resolve: Resolve, options?: Partial<SpaceCredentialKeepaliveOptions>) => {
	const renewed: string[] = [];
	const errors: [SpaceRef, unknown][] = [];

	const keepalive = new SpaceCredentialKeepalive({
		credentialResolver: { resolve },
		spaces: [SPACE],
		onRenew: (_space, credential) => renewed.push(credential.token),
		onError: (space, error) => errors.push([space, error]),
		...options,
	});

	return { keepalive, renewed, errors };
};

/** lets work which isn't waiting on a timer settle */
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('renewal', () => {
	it('happens right away, then whenever a credential is due', async () => {
		let count = 0;
		const { renewed } = setup(async (space) => createCredential(space, `token-${++count}`));

		await flush();
		expect(renewed).toEqual(['token-1']);

		await vi.advanceTimersByTimeAsync(RENEW_AFTER - 1);
		expect(renewed).toEqual(['token-1']);

		await vi.advanceTimersByTimeAsync(1);
		expect(renewed).toEqual(['token-1', 'token-2']);
	});

	it('adopts a credential that something else has renewed', async () => {
		let cached = createCredential(SPACE, 'token-1');
		const resolve = vi.fn<Resolve>(async () => cached);
		const { renewed } = setup(resolve);
		await flush();

		await vi.advanceTimersByTimeAsync(200_000);
		cached = createCredential(SPACE, 'token-external');
		await vi.advanceTimersByTimeAsync(RENEW_AFTER - 200_000);

		expect(renewed).toEqual(['token-1', 'token-external']);
		expect(resolve.mock.calls.map(([, options]) => options?.noCache)).toEqual([undefined, undefined]);
	});

	it('bypasses the cache if it still holds the previous credential', async () => {
		let cached = createCredential(SPACE, 'token-1');
		const { renewed } = setup(async (space, options) => {
			if (options?.noCache) {
				cached = createCredential(space, 'token-2');
			}
			return cached;
		});

		await flush();
		await vi.advanceTimersByTimeAsync(RENEW_AFTER);
		expect(renewed).toEqual(['token-1', 'token-2']);
	});

	it('is limited to a number of spaces at a time', async () => {
		const gates = [createGate(), createGate(), createGate()];
		const resolve = vi.fn<Resolve>(async (space) => {
			await gates[resolve.mock.calls.length - 1]!.pass();
			return createCredential(space, space);
		});
		const { renewed } = setup(resolve, { spaces: [SPACE, OTHER_SPACE, THIRD_SPACE], concurrency: 2 });

		await flush();
		expect(resolve).toHaveBeenCalledTimes(2);

		gates[0]!.release();
		await flush();
		expect(resolve).toHaveBeenCalledTimes(3);

		gates[1]!.release();
		gates[2]!.release();
		await flush();
		expect(renewed).toEqual([SPACE, OTHER_SPACE, THIRD_SPACE]);
	});
});

describe('failures', () => {
	it.each<[string, Error]>([
		['deleted', new SpaceDeletedError(SPACE)],
		['inaccessible', new SpaceAccessDeniedError(SPACE, 'not_authorized')],
	])('drop spaces which are %s', async (_name, error) => {
		const { keepalive, errors } = setup(() => Promise.reject(error));

		await flush();
		expect(errors).toEqual([[SPACE, error]]);
		expect(keepalive.has(SPACE)).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('are retried with increasing delays up to a limit, starting over after a success', async () => {
		const error = new SpaceSuspendedError(SPACE, 'deactivated');
		const attempts: number[] = [];
		let succeed = false;

		const { keepalive, renewed, errors } = setup(
			async (space) => {
				attempts.push(Date.now());
				if (!succeed) {
					throw error;
				}
				return createCredential(space, 'token');
			},
			{ retryDelay: 1_000, maxRetryDelay: 3_000 },
		);

		const delays = () => attempts.slice(1).map((time, index) => time - attempts[index]!);

		await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 3_000 + 3_000);
		expect(delays()).toEqual([1_000, 2_000, 3_000, 3_000]);
		expect(errors).toEqual(attempts.map(() => [SPACE, error]));
		expect(keepalive.has(SPACE)).toBe(true);

		succeed = true;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(renewed).toEqual(['token']);

		succeed = false;
		attempts.length = 0;
		await vi.advanceTimersByTimeAsync(RENEW_AFTER + 1_000);
		expect(delays()).toEqual([1_000]);
	});
});

describe('stopping', () => {
	it.each<[string, (keepalive: SpaceCredentialKeepalive, controller: AbortController) => void]>([
		['stop()', (keepalive) => keepalive.stop()],
		['disposal', (keepalive) => keepalive[Symbol.dispose]()],
		['its signal', (_keepalive, controller) => controller.abort()],
		['delete()', (keepalive) => expect(keepalive.delete(SPACE)).toBe(true)],
	])('through %s cancels renewals without reporting an error', async (_name, stop) => {
		const controller = new AbortController();
		const gate = createGate();
		let signal: AbortSignal | undefined;

		const { keepalive, errors } = setup(
			async (space, options) => {
				signal = options?.signal;
				await gate.pass(signal);
				return createCredential(space, 'token');
			},
			{ signal: controller.signal },
		);

		await gate.entered;
		stop(keepalive, controller);
		expect(signal!.aborted).toBe(true);
		expect(keepalive.size).toBe(0);

		await flush();
		expect(errors).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('cancels renewals scheduled for later', async () => {
		const { keepalive } = setup(async (space) => createCredential(space, 'token'));

		await flush();
		expect(vi.getTimerCount()).toBe(1);
		keepalive.stop();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('tracking', () => {
	it('ignores spaces it already tracks, or no longer does', async () => {
		const resolve = vi.fn<Resolve>(async (space) => createCredential(space, 'token'));
		const { keepalive } = setup(resolve, { spaces: [] });

		keepalive.add(SPACE);
		keepalive.add(SPACE);
		await flush();
		expect(resolve).toHaveBeenCalledTimes(1);

		expect(keepalive.delete(SPACE)).toBe(true);
		expect(keepalive.delete(SPACE)).toBe(false);
	});

	it('does nothing if already aborted', () => {
		const resolve = vi.fn<Resolve>();
		const { keepalive } = setup(resolve, { signal: AbortSignal.abort() });
		keepalive.add(OTHER_SPACE);

		expect(keepalive.size).toBe(0);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('validates its options', () => {
		const resolve = vi.fn<Resolve>();

		expect(() => setup(resolve, { concurrency: 0 })).toThrow(RangeError);
		expect(() => setup(resolve, { retryDelay: 0 })).toThrow(RangeError);
		expect(() => setup(resolve, { maxRetryDelay: 0 })).toThrow(RangeError);
		// @ts-expect-error not a space ref
		expect(() => setup(resolve, { spaces: ['not-a-space'] })).toThrow(TypeError);
		// @ts-expect-error not a space ref
		expect(() => setup(resolve, { spaces: [] }).keepalive.add('not-a-space')).toThrow(TypeError);
	});
});
