import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isLanguageCode } from './language.ts';

describe('isLanguageCode()', () => {
	testSyntax({
		is: isLanguageCode,
		valid: [
			...readVectors('language_syntax_valid'),
			// well-formed, whether or not they're registered or cased as recommended (RFC 5646 §2.1)
			'jaja',
			'JA',
			// extension singletons are case-insensitive, like private-use ones (RFC 5646 §2.1.1)
			'en-R-extended',
		],
		invalid: [
			...readVectors('language_syntax_invalid', ['jaja', 'JA']),
			// only one region is allowed
			'de-419-DE',
		],
	});
});
