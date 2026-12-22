import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isRecordKey } from './record-key.ts';

describe('isRecordKey()', () => {
	testSyntax({
		is: isRecordKey,
		valid: readVectors('recordkey_syntax_valid'),
		// the leading `#` reads as a comment in the vector file
		invalid: [...readVectors('recordkey_syntax_invalid'), '#extra'],
	});
});
