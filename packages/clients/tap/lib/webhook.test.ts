import { describe, expect, it, vi } from 'vitest';

import { identityMessage } from './_test-util/messages.ts';
import { formatAuthHeader } from './auth.ts';
import { type WebhookOptions, createWebhookHandler } from './webhook.ts';

const EVENT = JSON.stringify(identityMessage(1));

const setup = (options?: Partial<WebhookOptions>) => {
	const handle = vi.fn();
	const handler = createWebhookHandler({ adminPassword: 'hunter:2', handle, ...options });

	const post = (body = EVENT, authorization: string | undefined = formatAuthHeader('hunter:2')) => {
		return handler(
			new Request('http://app.test/webhook', {
				method: 'POST',
				headers: authorization !== undefined ? { authorization } : {},
				body,
			}),
		);
	};

	return { handle, handler, post };
};

it('acknowledges events once they are handled', async () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	const handle = vi.fn(() => promise);
	const responded = vi.fn();

	const response = setup({ handle }).post();
	void response.then(responded);
	await vi.waitUntil(() => handle.mock.calls.length > 0, { interval: 1 });
	expect(responded).not.toHaveBeenCalled();

	resolve();
	await expect(response).resolves.toMatchObject({ status: 200 });
	expect(handle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'identity', id: 1 }));
});

describe('authentication', () => {
	it.each(['', 'Basic', formatAuthHeader('hunter'), formatAuthHeader('hunter:22')])(
		'rejects %j',
		async (authorization) => {
			const { handle, post } = setup();

			await expect(post(EVENT, authorization)).resolves.toMatchObject({ status: 401 });
			expect(handle).not.toHaveBeenCalled();
		},
	);

	it('can be turned off, but not by accident', async () => {
		await expect(setup({ adminPassword: null }).post(EVENT, '')).resolves.toMatchObject({ status: 200 });

		expect(() => setup({ adminPassword: '' })).toThrow(TypeError);
		expect(() => setup({ adminPassword: undefined })).toThrow(TypeError);
	});
});

describe('failed events', () => {
	const problem = new Error(`nope`);
	const handle = () => {
		throw problem;
	};

	it('are sent again', async () => {
		const onError = vi.fn();

		await expect(setup({ handle, onError }).post()).resolves.toMatchObject({ status: 500 });
		expect(onError).toHaveBeenCalledExactlyOnceWith(problem, { event: expect.objectContaining({ id: 1 }) });
	});

	it('are acknowledged when told to skip', async () => {
		await expect(setup({ handle, onError: () => 'skip' }).post()).resolves.toMatchObject({ status: 200 });
	});
});

it('acknowledges events that are skipped, as they would be sent again forever', async () => {
	const onSkip = vi.fn();
	const { handle, post } = setup({ onSkip });

	await expect(post('not json')).resolves.toMatchObject({ status: 200 });
	expect(onSkip).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'invalid-message' }));
	expect(handle).not.toHaveBeenCalled();
});

it('only accepts POST requests', async () => {
	const response = await setup().handler(new Request('http://app.test/webhook'));
	expect(response.status).toBe(405);
});
