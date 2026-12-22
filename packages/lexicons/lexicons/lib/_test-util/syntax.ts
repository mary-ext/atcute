import { expect, it } from 'vitest';

const FIXTURES_DIR = '../../fixtures/syntax';

// @ts-expect-error -- provided by vite. the package has to stay free of node types
const vectorFiles: Record<string, string> = import.meta.glob('../../fixtures/syntax/*.txt', {
	query: '?raw',
	import: 'default',
	eager: true,
});

const MAX_TITLE_LENGTH = 80;

/**
 * reads the test vectors from an atproto interop file.
 *
 * @param name file name without its extension
 * @param except vectors to leave out, as we deliberately disagree with them
 * @returns one string per vector; whitespace is significant
 */
export const readVectors = (name: string, except: string[] = []): string[] => {
	const contents = vectorFiles[`${FIXTURES_DIR}/${name}.txt`];
	if (contents === undefined) {
		throw new Error(`no such vector file: ${name}`);
	}

	const vectors = contents.split('\n').filter((line) => line !== '' && !line.startsWith('#'));

	const unknown = except.find((value) => !vectors.includes(value));
	if (unknown !== undefined) {
		throw new Error(`no such vector in ${name}: ${unknown}`);
	}

	return vectors.filter((value) => !except.includes(value));
};

const toCases = (values: string[]): { title: string; value: string }[] => {
	return [...new Set(values)].map((value) => {
		const title =
			value.length > MAX_TITLE_LENGTH
				? `${value.slice(0, MAX_TITLE_LENGTH)}… (${value.length} characters)`
				: value;

		return { title: JSON.stringify(title), value };
	});
};

export interface SyntaxTestOptions {
	/** type guard to test */
	is: (input: unknown) => boolean;
	/** parser to test, which must throw a SyntaxError on whatever the type guard rejects */
	parse?: (input: string) => unknown;
	/** strings to accept */
	valid: string[];
	/** strings to reject */
	invalid: string[];
}

/**
 * registers one test per string for a syntax validator, along with one for non-strings.
 *
 * @param options validator and the strings to test it with
 */
export const testSyntax = ({ is, parse, valid, invalid }: SyntaxTestOptions): void => {
	it.each(toCases(valid))('accepts $title', ({ value }) => {
		expect(is(value)).toBe(true);
		expect(() => parse?.(value)).not.toThrow();
	});

	it.each(toCases(invalid))('rejects $title', ({ value }) => {
		expect(is(value)).toBe(false);

		if (parse !== undefined) {
			expect(() => parse(value)).toThrow(SyntaxError);
		}
	});

	it.each([null, undefined, 123, {}])('rejects %j', (value) => {
		expect(is(value)).toBe(false);
	});
};
