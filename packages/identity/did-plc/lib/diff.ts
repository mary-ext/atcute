import type * as t from './types.ts';

// #region types

interface Added<T> {
	type: 'added';
	prev: null;
	next: T;
}

interface Removed<T> {
	type: 'removed';
	prev: T;
	next: null;
}

interface Updated<T> {
	type: 'updated';
	prev: T;
	next: T;
}

/** values in both lists were put in a different order. `prev` and `next` are the entire lists */
interface Reordered<T> {
	type: 'reordered';
	prev: T[];
	next: T[];
}

type ListChange<T> = Added<T> | Removed<T> | Reordered<T>;

type MapChange<T> = Added<T> | Removed<T> | Updated<T>;

/** change to the rotation keys, whose order is their priority */
export type RotationKeyChange = { field: 'rotationKeys' } & ListChange<t.DidKeyString>;

/** change to the verification method with the given ID */
export type VerificationMethodChange = {
	field: 'verificationMethods';
	id: string;
} & MapChange<t.DidKeyString>;

/** change to the aliases. only the atproto handle can be `updated`, others are removed and added */
export type AliasChange = { field: 'alsoKnownAs' } & (ListChange<string> | Updated<string>);

/** change to the service with the given ID */
export type ServiceChange = { field: 'services'; id: string } & MapChange<t.Service>;

/** single difference between the identity fields of two operations */
export type OperationDataChange = RotationKeyChange | VerificationMethodChange | AliasChange | ServiceChange;

// #endregion

/**
 * lists what changed between the identity fields of two operations. repeated values in a list count as one
 *
 * @param prev identity fields to compare against
 * @param next identity fields with the changes
 * @returns changes grouped by field, empty if there are none
 */
export const diffOperationData = (prev: t.OperationData, next: t.OperationData): OperationDataChange[] => {
	const changes: OperationDataChange[] = [];

	for (const change of diffList(prev.rotationKeys, next.rotationKeys)) {
		changes.push({ field: 'rotationKeys', ...change });
	}
	for (const [id, change] of diffMap(prev.verificationMethods, next.verificationMethods, isSameKey)) {
		changes.push({ field: 'verificationMethods', id, ...change });
	}
	for (const change of diffAliases(prev.alsoKnownAs, next.alsoKnownAs)) {
		changes.push({ field: 'alsoKnownAs', ...change });
	}
	for (const [id, change] of diffMap(prev.services, next.services, isSameService)) {
		changes.push({ field: 'services', id, ...change });
	}

	return changes;
};

const diffAliases = (prev: string[], next: string[]): (ListChange<string> | Updated<string>)[] => {
	const changes = diffList(prev, next);

	const prevHandle = prev.find(isHandleAlias);
	const nextHandle = next.find(isHandleAlias);

	// a handle that's in both lists was only moved, or had another one put before it
	const removed = changes.find((change) => change.type === 'removed' && change.prev === prevHandle);
	const added = changes.find((change) => change.type === 'added' && change.next === nextHandle);

	if (prevHandle === undefined || nextHandle === undefined || !removed || !added) {
		return changes;
	}

	return [
		{ type: 'updated', prev: prevHandle, next: nextHandle },
		...changes.filter((change) => change !== removed && change !== added),
	];
};

const diffList = <T>(prev: T[], next: T[]): ListChange<T>[] => {
	const prevSet = new Set(prev);
	const nextSet = new Set(next);

	const changes: ListChange<T>[] = [];

	for (const value of prevSet) {
		if (!nextSet.has(value)) {
			changes.push({ type: 'removed', prev: value, next: null });
		}
	}

	for (const value of nextSet) {
		if (!prevSet.has(value)) {
			changes.push({ type: 'added', prev: null, next: value });
		}
	}

	// additions and removals shift the values around them, which shouldn't count as reordering
	const prevKept = [...prevSet].filter((value) => nextSet.has(value));
	const nextKept = [...nextSet].filter((value) => prevSet.has(value));

	if (prevKept.some((value, idx) => value !== nextKept[idx])) {
		changes.push({ type: 'reordered', prev, next });
	}

	return changes;
};

const diffMap = <T>(
	prev: Record<string, T>,
	next: Record<string, T>,
	isSame: (a: T, b: T) => boolean,
): [id: string, change: MapChange<T>][] => {
	const changes: [id: string, change: MapChange<T>][] = [];

	for (const [id, value] of Object.entries(prev)) {
		// IDs can be anything, including names that objects inherit like `constructor`
		if (!Object.hasOwn(next, id)) {
			changes.push([id, { type: 'removed', prev: value, next: null }]);
		} else if (!isSame(value, next[id]!)) {
			changes.push([id, { type: 'updated', prev: value, next: next[id]! }]);
		}
	}

	for (const [id, value] of Object.entries(next)) {
		if (!Object.hasOwn(prev, id)) {
			changes.push([id, { type: 'added', prev: null, next: value }]);
		}
	}

	return changes;
};

const isHandleAlias = (uri: string): boolean => uri.startsWith('at://');

const isSameKey = (a: t.DidKeyString, b: t.DidKeyString): boolean => a === b;

const isSameService = (a: t.Service, b: t.Service): boolean => {
	return a.type === b.type && a.endpoint === b.endpoint;
};
