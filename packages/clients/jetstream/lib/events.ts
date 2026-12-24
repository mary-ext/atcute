import type { ComAtprotoSyncSubscribeRepos } from '@atcute/atproto';
import type { Cid, Datetime, Did, Nsid, RecordKey, ResourceUri, Tid } from '@atcute/lexicons/syntax';

import type * as SubscribeEvents from './lexicons/types/network/bsky/jetstream/subscribeEvents.ts';

/** event kind */
export type EventKind = 'account' | 'commit' | 'identity' | 'sync';

interface BaseEvent {
	/** event kind */
	kind: EventKind;
	/** DID of the repository */
	did: Did;
	/** cursor to resume from, a timestamp in microseconds. same as `seq` on servers without `witnessedAt` */
	cursor: number;
	/** sequence number, specific to the server */
	seq: number;
	/** event timestamp, can be overridden by the server for commits */
	time: Datetime;
	/** when the server received the event, omitted by older servers */
	witnessedAt?: Datetime;
}

interface BaseCommitEvent<TCollection extends string> extends BaseEvent {
	kind: 'commit';
	/** record collection */
	collection: TCollection;
	/** record key */
	rkey: RecordKey;
	/** record AT-URI */
	uri: ResourceUri;
	/** repository revision */
	rev: Tid;
}

/** created or updated record */
export interface PutCommitEvent<
	TCollection extends string = Nsid,
	TRecord = Record<string, unknown>,
> extends BaseCommitEvent<TCollection> {
	/** operation, `resync` if an existing record is sent again after a `sync` event */
	operation: 'create' | 'resync' | 'update';
	/** record CID */
	cid: Cid;
	/** record contents, validated if the collection was given as a schema */
	record: TRecord;
}

/** deleted record */
export interface DeleteCommitEvent<TCollection extends string = Nsid> extends BaseCommitEvent<TCollection> {
	operation: 'delete';
}

/** record operation */
export type CommitEvent<TCollection extends string = Nsid, TRecord = Record<string, unknown>> =
	| DeleteCommitEvent<TCollection>
	| PutCommitEvent<TCollection, TRecord>;

/** handle or DID document change */
export interface IdentityEvent extends BaseEvent {
	kind: 'identity';
	/** relay event, its `seq` and `time` are the relay's */
	identity: ComAtprotoSyncSubscribeRepos.Identity;
}

/** account status change */
export interface AccountEvent extends BaseEvent {
	kind: 'account';
	/** relay event, its `seq` and `time` are the relay's */
	account: ComAtprotoSyncSubscribeRepos.Account;
}

/** repository that went out of sync. existing records follow as `resync` commits, others are gone */
export interface SyncEvent extends BaseEvent {
	kind: 'sync';
	/** relay event, its `seq` and `time` are the relay's */
	sync: ComAtprotoSyncSubscribeRepos.Sync;
}

/** any Jetstream event */
export type JetstreamEvent = AccountEvent | CommitEvent | IdentityEvent | SyncEvent;

/** stream advisory */
export type StreamInfo = SubscribeEvents.Info;
