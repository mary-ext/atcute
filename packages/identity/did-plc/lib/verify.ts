import { DISPUTE_WINDOW } from './constants.ts';
import { toDocumentData } from './document.ts';
import * as err from './errors.ts';
import { deriveDid, getOperationCid, normalizeOperation, verifyOperationSignature } from './operations.ts';
import type * as t from './types.ts';

// #region single operation

/**
 * checks that an operation properly follows another, for when only the latest operation is at hand.
 *
 * this can't tell whether a dispute is allowed, use {@link verifyNextEntry} for that.
 *
 * @param base operation expected to be followed. it has to come from a trusted source
 * @param op operation to check
 * @returns key the operation was signed with
 * @throws {ImproperOperationError} if the operation doesn't follow `base`
 * @throws {InvalidSignatureError} if the operation isn't signed by a rotation key of `base`
 */
export const verifyOperation = async (
	base: t.CompatibleOperationOrTombstone,
	op: t.CompatibleOperationOrTombstone,
): Promise<t.DidKeyString> => {
	if (base.type === 'plc_tombstone') {
		throw new err.ImproperOperationError(op, `did is tombstoned`);
	}

	if (op.prev !== getOperationCid(base)) {
		throw new err.ImproperOperationError(op, `prev does not match the base op`);
	}

	return await assertSignature(normalizeOperation(base).rotationKeys, op);
};

const assertSignature = async (
	allowedSigners: readonly t.DidKeyString[],
	op: t.CompatibleOperationOrTombstone,
): Promise<t.DidKeyString> => {
	const signedBy = await verifyOperationSignature(allowedSigners, op);
	if (signedBy === null) {
		throw new err.InvalidSignatureError(op, allowedSigners);
	}

	return signedBy;
};

// #endregion

// #region log

/** audit log entry whose operation has been verified */
export interface VerifiedAuditEntry<
	T extends t.CompatibleOperationOrTombstone = t.CompatibleOperationOrTombstone,
> extends t.AuditEntry<T> {
	/** keys which were allowed to sign the operation, highest priority first */
	allowedSigners: t.DidKeyString[];
	/** key the operation was signed with */
	signedBy: t.DidKeyString;
}

/** entry to be verified, {@link t.AuditEntry} and {@link t.SequencedEntry} both work */
export interface ProposedEntry {
	operation: t.CompatibleOperationOrTombstone;
	/** when the directory accepted the operation */
	createdAt: string;
	/** checked against the DID the log belongs to if present */
	did?: t.DidPlcString;
	/** checked against the operation if present */
	cid?: string;
}

/** result returned by {@link verifyNextEntry} */
export interface VerifiedNextEntry {
	/** the verified entry */
	entry: VerifiedAuditEntry;
	/** operations in effect after the entry, which is the last of them */
	canonical: VerifiedAuditEntry[];
	/** operations undone by the entry */
	nullified: VerifiedAuditEntry[];
}

/**
 * verifies an entry against the log it's being added to, useful for keeping a log up to date.
 *
 * directories have to check new operations with `assertValidOperation` as well, which is left out here as
 * existing operations can break those constraints.
 *
 * @param did identity the log belongs to
 * @param canonical operations currently in effect, as returned from a previous verification. empty if the
 *   entry is a genesis operation
 * @param proposed entry to verify
 * @returns the verified entry, and what becomes of the log
 * @throws {ImproperOperationError} if the entry doesn't fit into the log
 * @throws {InvalidHashError} if the operation doesn't match its CID
 * @throws {GenesisHashError} if the genesis operation belongs to another DID
 * @throws {InvalidSignatureError} if the operation isn't signed by a key allowed to
 * @throws {LateDisputeError} if the entry disputes an operation past the dispute window
 */
export const verifyNextEntry = async (
	did: t.DidPlcString,
	canonical: readonly VerifiedAuditEntry[],
	proposed: ProposedEntry,
): Promise<VerifiedNextEntry> => {
	const { operation, createdAt } = proposed;

	if (proposed.did !== undefined && proposed.did !== did) {
		throw new err.ImproperOperationError(operation, `entry belongs to another did`);
	}

	const time = Date.parse(createdAt);
	if (Number.isNaN(time)) {
		throw new err.ImproperOperationError(operation, `invalid timestamp`);
	}

	const cid = getOperationCid(operation);
	if (proposed.cid !== undefined && proposed.cid !== cid) {
		throw new err.InvalidHashError(operation, proposed.cid, cid);
	}

	const accept = async (keep: number, allowedSigners: t.DidKeyString[]): Promise<VerifiedNextEntry> => {
		const signedBy = await assertSignature(allowedSigners, operation);
		const entry: VerifiedAuditEntry = {
			did,
			operation,
			cid,
			nullified: false,
			createdAt,
			allowedSigners,
			signedBy,
		};

		return {
			entry,
			canonical: [...canonical.slice(0, keep), entry],
			// oxlint-disable-next-line oxc/no-map-spread -- entries belong to the caller
			nullified: canonical.slice(keep).map((undone) => ({ ...undone, nullified: true })),
		};
	};

	const head = canonical.at(-1);
	if (head === undefined) {
		if (operation.type === 'plc_tombstone') {
			throw new err.ImproperOperationError(operation, `expected genesis op to not be tombstone`);
		}
		if (operation.prev !== null) {
			throw new err.ImproperOperationError(operation, `expected null prev on genesis op`);
		}

		const actualDid = deriveDid(operation);
		if (actualDid !== did) {
			throw new err.GenesisHashError(operation, did, actualDid);
		}

		return await accept(0, normalizeOperation(operation).rotationKeys);
	}

	const { prev } = operation;
	if (prev === null) {
		throw new err.ImproperOperationError(operation, `expected prev op`);
	}

	const baseIndex = canonical.findIndex((entry) => entry.cid === prev);
	const base = canonical[baseIndex];
	if (base === undefined) {
		throw new err.ImproperOperationError(operation, `prev op not in history`);
	}
	if (base.operation.type === 'plc_tombstone') {
		throw new err.ImproperOperationError(operation, `did is tombstoned`);
	}

	if (time <= Date.parse(head.createdAt)) {
		throw new err.ImproperOperationError(operation, `expected timestamp to be later than the last op`);
	}

	const disputed = canonical[baseIndex + 1];
	if (disputed === undefined) {
		return await accept(baseIndex + 1, normalizeOperation(base.operation).rotationKeys);
	}

	const lapsed = time - Date.parse(disputed.createdAt);
	if (lapsed > DISPUTE_WINDOW) {
		throw new err.LateDisputeError(operation, lapsed);
	}

	return await accept(baseIndex + 1, getDisputeSigners(base.operation, disputed));
};

/** audit log that has been verified */
export interface VerifiedAuditLog {
	/** identity the log belongs to */
	did: t.DidPlcString;
	/** first operation of the identity */
	genesis: VerifiedAuditEntry<t.CompatibleOperation>;
	/** last operation in effect */
	head: VerifiedAuditEntry;
	/** operations in effect, oldest first */
	canonical: VerifiedAuditEntry[];
	/** operations undone by a dispute, in the order they were undone */
	nullified: VerifiedAuditEntry[];
	/** current state of the identity, or null if it's tombstoned */
	data: t.DocumentData | null;
}

/**
 * verifies the audit log of an identity.
 *
 * a valid log can still be incomplete, as there's no way to tell if the directory has left out the latest
 * operations.
 *
 * @param did identity the log belongs to
 * @param entries every entry of the log, oldest first
 * @returns verified log
 * @throws {PlcError} if the log is empty, or for any of the reasons in {@link verifyNextEntry}
 * @throws {ImproperOperationError} if an entry is wrongly listed as nullified or not
 */
export const verifyAuditLog = async (
	did: t.DidPlcString,
	entries: readonly t.AuditEntry[],
): Promise<VerifiedAuditLog> => {
	let canonical: VerifiedAuditEntry[] = [];
	const nullified: VerifiedAuditEntry[] = [];

	for (const entry of entries) {
		const result = await verifyNextEntry(did, canonical, entry);

		canonical = result.canonical;
		nullified.push(...result.nullified);
	}

	const genesis = canonical[0];
	const head = canonical.at(-1);
	if (genesis === undefined || head === undefined) {
		throw new err.PlcError(`audit log is empty`);
	}

	const nullifiedCids = new Set(nullified.map((entry) => entry.cid));
	for (const entry of entries) {
		if (entry.nullified !== nullifiedCids.has(entry.cid)) {
			throw new err.ImproperOperationError(
				entry.operation,
				entry.nullified ? `expected op to not be nullified` : `expected op to be nullified`,
			);
		}
	}

	return {
		did,
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a genesis op can't be a tombstone
		genesis: genesis as VerifiedAuditEntry<t.CompatibleOperation>,
		head,
		canonical,
		nullified,
		data: toDocumentData(did, head.operation),
	};
};

// #endregion

// #region disputes

/** returns the keys of higher priority than the one which signed the disputed operation */
const getDisputeSigners = (base: t.CompatibleOperation, disputed: VerifiedAuditEntry): t.DidKeyString[] => {
	const { rotationKeys } = normalizeOperation(base);
	const rank = rotationKeys.indexOf(disputed.signedBy);

	return rank !== -1 ? rotationKeys.slice(0, rank) : [];
};

/**
 * checks whether an operation can still be disputed
 *
 * @param disputed entry of the operation
 * @param now current time in milliseconds
 * @returns true if it's within the dispute window
 */
export const isDisputePeriodActive = (
	disputed: Pick<t.AuditEntry, 'createdAt'>,
	now: number = Date.now(),
): boolean => {
	return now - Date.parse(disputed.createdAt) <= DISPUTE_WINDOW;
};

/** operation that can be disputed */
export interface DisputeCandidate {
	/** last entry to keep, whose operation is what the dispute has to follow */
	base: VerifiedAuditEntry<t.CompatibleOperation>;
	/** entry to undo, along with every entry after it */
	disputed: VerifiedAuditEntry;
	/** time the dispute window ends, in milliseconds */
	expiresAt: number;
}

/**
 * finds the operations that a key can dispute
 *
 * @param canonical operations currently in effect
 * @param key rotation key to sign the dispute with
 * @param now current time in milliseconds
 * @returns operations which can be disputed, oldest first
 */
export const getDisputeCandidates = (
	canonical: readonly VerifiedAuditEntry[],
	key: t.DidKeyString,
	now: number = Date.now(),
): DisputeCandidate[] => {
	const candidates: DisputeCandidate[] = [];

	for (let idx = 1, len = canonical.length; idx < len; idx++) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an entry with a successor can't be a tombstone
		const base = canonical[idx - 1] as VerifiedAuditEntry<t.CompatibleOperation>;
		const disputed = canonical[idx]!;

		if (!isDisputePeriodActive(disputed, now)) {
			continue;
		}

		if (getDisputeSigners(base.operation, disputed).includes(key)) {
			candidates.push({ base, disputed, expiresAt: Date.parse(disputed.createdAt) + DISPUTE_WINDOW });
		}
	}

	return candidates;
};

// #endregion
