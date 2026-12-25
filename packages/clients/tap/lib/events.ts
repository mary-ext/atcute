import type { Cid, Did, Handle, Nsid, RecordKey, ResourceUri, Tid } from '@atcute/lexicons/syntax';
import type { ValidationError } from '@atcute/lexicons/validations';

interface BaseEvent {
	/** event kind */
	kind: 'identity' | 'record';
	/** delivery ID, can be reused after Tap restarts */
	id: number;
	/** DID of the repository */
	did: Did;
}

interface BaseRecordEvent<TCollection extends string> extends BaseEvent {
	kind: 'record';
	/** record collection */
	collection: TCollection;
	/** record key */
	rkey: RecordKey;
	/** record AT-URI */
	uri: ResourceUri;
	/** repository revision */
	rev: Tid;
	/** false if it's from a backfill or resync */
	live: boolean;
}

/** created or updated record */
export interface PutRecordEvent<
	TCollection extends string = Nsid,
	TRecord = Record<string, unknown>,
> extends BaseRecordEvent<TCollection> {
	/** record operation */
	operation: 'create' | 'update';
	/** record CID */
	cid: Cid;
	/** record contents, validated if the collection was given as a schema */
	record: TRecord;
}

/** deleted record */
export interface DeleteRecordEvent<TCollection extends string = Nsid> extends BaseRecordEvent<TCollection> {
	/** record operation */
	operation: 'delete';
}

/** record change */
export type RecordEvent<TCollection extends string = Nsid, TRecord = Record<string, unknown>> =
	| DeleteRecordEvent<TCollection>
	| PutRecordEvent<TCollection, TRecord>;

/** account status */
export type AccountStatus =
	| 'active'
	| 'deactivated'
	| 'deleted'
	| 'suspended'
	| 'takendown'
	// oxlint-disable-next-line typescript/ban-types -- keeps completions for the known ones
	| (string & {});

/** handle or account status change */
export interface IdentityEvent extends BaseEvent {
	kind: 'identity';
	/** account handle, omitted if not resolved yet */
	handle?: Handle;
	/** whether the account is active */
	active: boolean;
	/** account status */
	status: AccountStatus;
}

/** any Tap event */
export type TapEvent = IdentityEvent | RecordEvent;

/** event that's acknowledged without being handled */
export type SkippedEvent =
	| {
			/** malformed or unsupported event */
			reason: 'invalid-message';
			/** raw JSON message */
			message: string;
			/** validation error */
			error: Error;
	  }
	| {
			/** record doesn't match its schema */
			reason: 'invalid-record';
			/** event with the unvalidated record */
			event: PutRecordEvent;
			/** validation error */
			error: ValidationError;
	  }
	| {
			/** collection isn't in `collections` */
			reason: 'unlisted-collection';
			/** event with the unvalidated record */
			event: RecordEvent;
	  };
