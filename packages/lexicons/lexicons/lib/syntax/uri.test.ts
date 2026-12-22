import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isGenericUri } from './uri.ts';

describe('isGenericUri()', () => {
	testSyntax({
		is: isGenericUri,
		valid: [
			...readVectors('uri_syntax_valid'),
			// schemes may contain `+`, `-`, and `.` (RFC 3986 §3.1)
			'content-type:text/plan',
			'microsoft.windows.camera:thing',
			'git+ssh://example.com/repo',
			'go://?Mercedes%20Benz',
			// long, but not too long
			'https://example.com/' + 'x'.repeat(5000),
		],
		invalid: [
			...readVectors('uri_syntax_invalid'),
			// schemes start with a letter and can't contain `_`
			'1http://example.com',
			'_http://example.com',
			'foo_bar:baz',
			// too long, the limit is 8 kilobytes
			'https://example.com/' + 'x'.repeat(8200),
		],
	});
});
