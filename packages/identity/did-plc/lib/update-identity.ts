import type { PlcClient, PlcRequestOptions } from './client.ts';
import * as err from './errors.ts';
import { buildUpdateOperation, getOperationCid, signOperation } from './operations.ts';
import type * as t from './types.ts';
import { assertValidOperation } from './validate.ts';
import { verifyAuditLog, verifyOperation } from './verify.ts';

/** operation submitted by {@link updateIdentity} */
export interface SubmittedOperation {
	/** CID of the operation */
	cid: string;
	operation: t.Operation;
}

/**
 * updates an identity from its current state, which is verified first so that a directory can't have you sign
 * over changes that it made up.
 *
 * @param client client for the directory to update
 * @param did identity to update
 * @param signer signer for one of the identity's rotation keys
 * @param update returns the fields to change, the rest are left as they are. return null to not change
 *   anything
 * @param options request options
 * @returns submitted operation, or null if `update` returned null
 * @throws {ImproperOperationError} if the identity is tombstoned
 * @throws {InvalidSignatureError} if the signer isn't for one of the identity's rotation keys
 * @throws {TypeError} if the signer returns a signature that's not 64 bytes long
 * @throws {OperationConstraintError} if the update wouldn't be accepted by the directory
 * @throws {PlcConflictError} if the identity was changed by something else in the meantime, in which case
 *   it's safe to call this again
 * @throws {PlcClientError} if the directory returns an error
 * @throws {PlcError} if the audit log is invalid
 */
export function updateIdentity(
	client: PlcClient,
	did: t.DidPlcString,
	signer: t.PlcSigner,
	update: (current: t.DocumentData) => Partial<t.OperationData>,
	options?: PlcRequestOptions,
): Promise<SubmittedOperation>;
export function updateIdentity(
	client: PlcClient,
	did: t.DidPlcString,
	signer: t.PlcSigner,
	update: (current: t.DocumentData) => Partial<t.OperationData> | null,
	options?: PlcRequestOptions,
): Promise<SubmittedOperation | null>;
export async function updateIdentity(
	client: PlcClient,
	did: t.DidPlcString,
	signer: t.PlcSigner,
	update: (current: t.DocumentData) => Partial<t.OperationData> | null,
	options?: PlcRequestOptions,
): Promise<SubmittedOperation | null> {
	const { head, data } = await verifyAuditLog(did, await client.getAuditLog(did, options));

	const base = head.operation;
	if (base.type === 'plc_tombstone' || data === null) {
		throw new err.ImproperOperationError(base, `did is tombstoned`);
	}

	const patch = update(data);
	if (patch === null) {
		return null;
	}

	const unsigned = buildUpdateOperation(base, () => patch);
	assertValidOperation(unsigned, base);

	const operation = await signOperation(unsigned, signer);
	await verifyOperation(base, operation);

	await client.submitOperation(did, operation, options);

	return { cid: getOperationCid(operation), operation };
}
