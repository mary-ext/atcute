import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isHandle } from './handle.ts';

describe('isHandle()', () => {
	testSyntax({
		is: isHandle,
		valid: readVectors('handle_syntax_valid'),
		invalid: readVectors('handle_syntax_invalid'),
	});
});
