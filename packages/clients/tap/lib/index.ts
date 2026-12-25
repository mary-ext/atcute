export { ConnectionError } from '@atcute/util-ws';

export type { AnyRecordSchema, CollectionFilter, EventFor } from './collections.ts';
export type {
	BaseConsumeOptions,
	ConsumeBatchesOptions,
	ConsumeOptions,
	Consumer,
	FailureDecision,
	FailureHandler,
	FailureInfo,
} from './consumer.ts';
export { TapError } from './errors.ts';
export type * from './events.ts';
export {
	type Cursors,
	type RepoInfo,
	type RepoState,
	type RequestOptions,
	TapClient,
	type TapClientOptions,
} from './tap-client.ts';
export { type WebhookOptions, createWebhookHandler } from './webhook.ts';
