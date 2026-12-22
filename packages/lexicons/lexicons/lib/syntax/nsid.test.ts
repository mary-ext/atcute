import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isNsid } from './nsid.ts';

describe('isNsid()', () => {
	testSyntax({
		is: isNsid,
		valid: readVectors('nsid_syntax_valid'),
		invalid: readVectors('nsid_syntax_invalid'),
	});
});
