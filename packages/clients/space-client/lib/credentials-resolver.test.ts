import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	type FakeAuthority,
	OTHER_SPACE,
	SPACE,
	createAuthority,
	createGate,
	xrpcError,
} from './_test-util/authority.ts';
import { XrpcSpaceCredentialResolver, type XrpcSpaceCredentialResolverOptions } from './credentials.ts';
import { SpaceAccessDeniedError, SpaceDeletedError, SpaceSuspendedError } from './errors.ts';

let authority: FakeAuthority;

beforeEach(async () => {
	authority = await createAuthority();
});

afterEach(() => {
	vi.useRealTimers();
});

const createResolver = (options?: Partial<XrpcSpaceCredentialResolverOptions>) => {
	return new XrpcSpaceCredentialResolver({
		didResolver: authority.didResolver,
		fetch: authority.fetch,
		...options,
	});
};

describe('caching', () => {
	it('shares a credential between callers until evicted', async () => {
		const resolver = createResolver();

		const [first, concurrent] = await Promise.all([resolver.resolve(SPACE), resolver.resolve(SPACE)]);
		expect(concurrent).toBe(first);
		await expect(resolver.resolve(SPACE)).resolves.toBe(first);
		expect(authority.calls).toHaveLength(1);

		resolver.evict(SPACE);
		await expect(resolver.resolve(SPACE)).resolves.not.toBe(first);
		expect(authority.calls).toHaveLength(2);
	});

	it('keeps short-lived credentials for half of their lifetime', async () => {
		// shorter than the leeway
		authority.mint = { expiresIn: 10 };
		const resolver = createResolver({ leeway: 60_000 });

		const first = await resolver.resolve(SPACE);
		await expect(resolver.resolve(SPACE)).resolves.toBe(first);
	});

	it('drops credentials due for renewal', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const resolver = createResolver();
		const first = await resolver.resolve(SPACE);

		vi.setSystemTime(first.renewAt - 1);
		await expect(resolver.resolve(SPACE)).resolves.toBe(first);

		vi.setSystemTime(first.renewAt);
		await expect(resolver.resolve(SPACE)).resolves.not.toBe(first);
	});

	it('holds on to a limited number of credentials', async () => {
		const resolver = createResolver({ maxEntries: 1 });

		const first = await resolver.resolve(SPACE);
		await resolver.resolve(OTHER_SPACE);
		await expect(resolver.resolve(SPACE)).resolves.not.toBe(first);
	});

	it.each([
		{ error: 'SpaceDeleted', type: SpaceDeletedError, kept: false },
		{ error: 'AccountNotAuthorized', type: SpaceAccessDeniedError, kept: false },
		// might come back
		{ error: 'RepoSuspended', type: SpaceSuspendedError, kept: true },
	])('keeps the credential after $error while refreshing: $kept', async ({ error, type, kept }) => {
		const resolver = createResolver();
		const first = await resolver.resolve(SPACE);

		authority.intercept = () => xrpcError(error);
		await expect(resolver.resolve(SPACE, { noCache: true })).rejects.toThrow(type);

		authority.intercept = undefined;
		const next = await resolver.resolve(SPACE);
		expect(next === first).toBe(kept);
	});
});

describe('evict()', () => {
	it('keeps a request already underway from being cached', async () => {
		const gate = createGate();
		authority.intercept = () => gate.pass();
		const resolver = createResolver();

		const pending = resolver.resolve(SPACE);
		await gate.entered;
		resolver.evict(SPACE);
		gate.release();

		const first = await pending;
		await expect(resolver.resolve(SPACE)).resolves.not.toBe(first);
	});

	it('only affects the given credential, if any', async () => {
		const resolver = createResolver();
		const first = await resolver.resolve(SPACE);

		const gate = createGate();
		authority.intercept = () => gate.pass();
		const refreshes = [
			resolver.resolve(SPACE, { noCache: true }),
			resolver.resolve(SPACE, { noCache: true }),
		];
		await gate.entered;

		// the refresh carries on, and later callers wait for it
		resolver.evict(SPACE, first);
		const joined = resolver.resolve(SPACE);
		gate.release();

		const second = await joined;
		expect(second).not.toBe(first);
		await expect(Promise.all(refreshes)).resolves.toEqual([second, second]);
		expect(authority.calls).toHaveLength(2);

		resolver.evict(SPACE, first);
		await expect(resolver.resolve(SPACE)).resolves.toBe(second);

		resolver.evict(SPACE, second);
		await expect(resolver.resolve(SPACE)).resolves.not.toBe(second);
	});
});

describe('aborting', () => {
	it('only affects the caller while others are still waiting', async () => {
		const gate = createGate();
		authority.intercept = (_input, init) => gate.pass(init.signal);
		const resolver = createResolver();

		const controller = new AbortController();
		const aborted = resolver.resolve(SPACE, { signal: controller.signal });
		const other = resolver.resolve(SPACE, { signal: new AbortController().signal });
		await gate.entered;

		const reason = new Error('caller left');
		controller.abort(reason);
		await expect(aborted).rejects.toBe(reason);

		gate.release();
		await expect(other).resolves.toMatchObject({ space: SPACE });
		expect(authority.calls).toHaveLength(1);
	});

	it('cancels the request once nobody is waiting', async () => {
		const gate = createGate();
		const cancelled = Promise.withResolvers<unknown>();
		authority.intercept = (_input, init) => {
			init.signal!.addEventListener('abort', () => cancelled.resolve(init.signal!.reason));
			return gate.pass(init.signal);
		};

		const controller = new AbortController();
		const pending = createResolver().resolve(SPACE, { signal: controller.signal });
		await gate.entered;

		const reason = new Error('caller left');
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		await expect(cancelled.promise).resolves.toBe(reason);
	});

	it('takes precedence over a cached credential', async () => {
		const resolver = createResolver();
		await resolver.resolve(SPACE);

		const reason = new Error('already gone');
		await expect(resolver.resolve(SPACE, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
	});
});
