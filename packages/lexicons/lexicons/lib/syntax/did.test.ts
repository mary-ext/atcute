import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isDid } from './did.ts';

describe('isDid()', () => {
	testSyntax({
		is: isDid,
		valid: readVectors('did_syntax_valid'),
		invalid: readVectors('did_syntax_invalid'),
	});
});
