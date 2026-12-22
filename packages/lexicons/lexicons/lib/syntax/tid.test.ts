import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isTid } from './tid.ts';

describe('isTid()', () => {
	testSyntax({
		is: isTid,
		valid: [
			...readVectors('tid_syntax_valid'),
			// the first character goes up to `j`, as the top bit is always 0
			'a222222222222',
			'j222222222222',
			'azzzzzzzzzzzz',
		],
		invalid: readVectors('tid_syntax_invalid'),
	});
});
