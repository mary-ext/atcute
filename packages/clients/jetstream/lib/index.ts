export { ConnectionError, ProtocolError, SubscriptionError } from '@atcute/xrpc-subscription';

export type * from './events.ts';
export type { AnyRecordSchema, CollectionFilter, EventFor } from './filters.ts';
export * from './lexicons/index.ts';
export {
	type EventSubscription,
	type SubscribeEventsOptions,
	type UpdateOptions,
	subscribeEvents,
} from './subscribe-events.ts';
