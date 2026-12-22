import { describe } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isActorIdentifier } from './at-identifier.ts';

describe('isActorIdentifier()', () => {
	testSyntax({
		is: isActorIdentifier,
		valid: readVectors('atidentifier_syntax_valid'),
		invalid: readVectors('atidentifier_syntax_invalid'),
	});
});
