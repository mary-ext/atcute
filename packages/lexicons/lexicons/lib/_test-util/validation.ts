import { expect } from 'vitest';

import * as v from '../validations/index.ts';

/**
 * asserts that a schema accepts a value, whichever way it's run, without changing it.
 *
 * @param schema schema to test
 * @param input value to accept
 * @param options validation options
 */
export const expectValid = (schema: v.BaseSchema, input: unknown, options?: v.ValidationOptions): void => {
	expect(v.is(schema, input, options), `is(${JSON.stringify(input)})`).toBe(true);
	expect(v.safeParse(schema, input, options)).toEqual({ ok: true, value: input });
};

/**
 * asserts that a schema rejects a value, whichever way it's run.
 *
 * @param schema schema to test
 * @param input value to reject
 * @param issues issues which should be reported
 * @param options validation options
 */
export const expectIssues = (
	schema: v.BaseSchema,
	input: unknown,
	issues: v.Issue[],
	options?: v.ValidationOptions,
): void => {
	const result = v.safeParse(schema, input, options);

	expect(v.is(schema, input, options), `is(${JSON.stringify(input)})`).toBe(false);
	expect(result.ok).toBe(false);
	expect(result).toHaveProperty('issues', issues);
};

/**
 * formats the error for a rejected value.
 *
 * @param schema schema to run
 * @param input value to reject
 * @returns error message
 * @throws {TypeError} if the value was accepted
 */
export const getErrorMessage = (schema: v.BaseSchema, input: unknown): string => {
	const result = v.safeParse(schema, input);
	if (result.ok) {
		throw new TypeError(`expected value to be rejected`);
	}

	return result.message;
};
