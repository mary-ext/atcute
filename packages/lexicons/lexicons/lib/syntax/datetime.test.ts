import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isDatetime } from './datetime.ts';

describe('isDatetime()', () => {
	testSyntax({
		is: isDatetime,
		valid: readVectors('datetime_syntax_valid', ['0000-01-01T00:00:00.000Z']),
		invalid: [
			...readVectors('datetime_syntax_invalid'),
			// superficially fine, but not valid for semantic reasons (e.g. "month zero")
			...readVectors('datetime_parse_invalid'),
			// there's no year zero
			'0000-01-01T00:00:00.000Z',
		],
	});
});
