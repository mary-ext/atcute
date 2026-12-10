import {
	type ArraySchema,
	type BaseSchema,
	type LiteralEnumSchema,
	type LiteralSchema,
	type ObjectSchema,
	type OptionalSchema,
	type ValidationResult,
	safeParse,
} from '@atcute/lexicons/validations';

import type { Literal } from '../../types/misc.ts';

type MaybeArray<T> = T | T[];

const isArraySchema = (schema: BaseSchema): schema is ArraySchema => {
	return schema.type === 'array';
};

const isOptionalSchema = (schema: BaseSchema): schema is OptionalSchema => {
	return schema.type === 'optional';
};

const isLiteralSchema = (schema: BaseSchema): schema is LiteralSchema => {
	return schema.type === 'literal';
};

const isLiteralEnumSchema = (schema: BaseSchema): schema is LiteralEnumSchema => {
	return schema.type === 'literal_enum';
};

const unwrapOptional = (schema: BaseSchema): BaseSchema => {
	return isOptionalSchema(schema) ? schema.wrapped : schema;
};

const unwrapArray = (schema: BaseSchema): BaseSchema => {
	return isArraySchema(schema) ? schema.item : schema;
};

const coerceBoolean = (str: string): boolean | null => {
	switch (str) {
		case 'true': {
			return true;
		}
		case 'false': {
			return false;
		}
	}

	return null;
};

const INTEGER_RE = /^-?\d+$/;

const coerceInteger = (str: string): number | null => {
	if (!INTEGER_RE.test(str)) {
		return null;
	}

	// `+ 0` normalizes `-0` to `0`
	return Number(str) + 0;
};

const buildLiteralEnumCoercer = (
	expected: readonly Literal[],
): ((x: string) => Literal | null) | undefined => {
	let hasBoolean = false;
	let hasNumber = false;
	let hasString = false;

	for (let idx = 0, len = expected.length; idx < len; idx++) {
		const value = expected[idx];
		switch (typeof value) {
			case 'boolean': {
				hasBoolean = true;
				break;
			}
			case 'number': {
				hasNumber = true;
				break;
			}
			case 'string': {
				hasString = true;
				break;
			}
		}
	}

	if (!hasBoolean && !hasNumber) {
		return undefined;
	}
	if (hasBoolean && !hasNumber && !hasString) {
		return coerceBoolean;
	}
	if (hasNumber && !hasBoolean && !hasString) {
		return coerceInteger;
	}

	const map = new Map<string, Literal>();
	for (let idx = 0, len = expected.length; idx < len; idx++) {
		const value = expected[idx]!;
		map.set(String(value), value);
	}

	return (str) => map.get(str) ?? null;
};

const isNonEmpty = (str: string): boolean => {
	return str !== '';
};

export const constructParamsHandler = (schema: ObjectSchema) => {
	const entries = Object.entries(schema.shape).map(([key, schema]) => {
		const nonnullable = unwrapOptional(schema);
		const singular = unwrapArray(nonnullable);

		let coerce: ((x: string) => Literal | null) | undefined;
		switch (singular.type) {
			case 'boolean': {
				coerce = coerceBoolean;
				break;
			}
			case 'integer': {
				coerce = coerceInteger;
				break;
			}
			case 'literal': {
				if (isLiteralSchema(singular)) {
					const expected = singular.expected;
					if (typeof expected === 'boolean') {
						coerce = coerceBoolean;
					} else if (typeof expected === 'number') {
						coerce = coerceInteger;
					}
				}
				break;
			}
			case 'literal_enum': {
				if (isLiteralEnumSchema(singular)) {
					coerce = buildLiteralEnumCoercer(singular.expected);
				}
				break;
			}
		}

		return {
			key: key,
			coerce: coerce,
			multiple: isArraySchema(nonnullable),
		};
	});

	const len = entries.length;

	return (searchParams: URLSearchParams): ValidationResult<Record<string, MaybeArray<Literal>>> => {
		const input: Record<string, MaybeArray<Literal | null>> = {};

		for (let idx = 0; idx < len; idx++) {
			const entry = entries[idx]!;
			const key = entry.key;
			const coerce = entry.coerce;

			const raw = searchParams.getAll(key).filter(isNonEmpty);
			const count = raw.length;

			if (count === 0) {
				continue;
			}

			let value: MaybeArray<Literal | null>;

			if (entry.multiple || count > 1) {
				value = coerce !== undefined ? raw.map(coerce) : raw;
			} else {
				const first = raw[0]!;
				value = coerce !== undefined ? coerce(first) : first;
			}

			/*#__INLINE__*/ set(input, key, value);
		}

		return safeParse(schema, input);
	};
};

const set = <K extends PropertyKey, V>(obj: Record<K, V>, key: NoInfer<K>, value: NoInfer<V>): void => {
	if (key === '__proto__') {
		Object.defineProperty(obj, key, { value });
	} else {
		obj[key] = value;
	}
};
