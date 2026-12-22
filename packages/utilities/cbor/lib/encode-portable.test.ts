import { toBase16 } from '@atcute/multibase';

import { expect, it, vi } from 'vitest';

import { VECTORS } from './_test-util/vectors.ts';
import { encode } from './index.ts';

// other runtimes take the ASCII fast path for strings of any length
vi.mock('./runtime.node.ts', () => ({ IS_NODE_RUNTIME: false }));

it.each(VECTORS.filter(([value]) => typeof value === 'string'))('encodes %j', (value, encoded) => {
	expect(toBase16(encode(value))).toBe(encoded);
});
