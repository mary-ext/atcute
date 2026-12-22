import { expect, it } from 'vitest';

import * as scope from './scope.ts';

const FOO = 'com.example.foo';
const BAR = 'com.example.bar';
const AUD = 'did:web:example.com#service';

interface ScopeCase {
	options: object;
	actual: string;
	expected: string;
}

/** builds a scope for each pair of options and expected result */
const scopeCases = <T extends object>(
	build: (options: T) => string,
	cases: [options: T, expected: string][],
): ScopeCase[] => {
	return cases.map(([options, expected]) => {
		return { options, actual: build(options), expected };
	});
};

it.each([
	...scopeCases(scope.repo, [
		[{ collection: [FOO] }, `repo?collection=${FOO}`],
		[{ collection: ['*'], action: ['create'] }, 'repo?collection=*&action=create'],
		[
			{ collection: [FOO, BAR], action: ['create', 'update'] },
			`repo?collection=${FOO}&collection=${BAR}&action=create&action=update`,
		],
	]),
	...scopeCases(scope.rpc, [
		[{ aud: '*', lxm: [FOO] }, `rpc?aud=*&lxm=${FOO}`],
		// the `#` would start a fragment, everything else about a DID stays readable
		[{ aud: AUD, lxm: ['*'] }, 'rpc?aud=did:web:example.com%23service&lxm=*'],
		[
			{ aud: 'did:web:localhost%3A3000#service', lxm: ['*'] },
			'rpc?aud=did:web:localhost%253A3000%23service&lxm=*',
		],
		[{ aud: AUD, lxm: [FOO, BAR] }, `rpc?aud=did:web:example.com%23service&lxm=${FOO}&lxm=${BAR}`],
	]),
	...scopeCases(scope.account, [
		[{ attr: 'repo' }, 'account?attr=repo'],
		[{ attr: 'email', action: 'manage' }, 'account?attr=email&action=manage'],
	]),
	...scopeCases(scope.blob, [
		[{ accept: ['*/*'] }, 'blob?accept=*/*'],
		[{ accept: ['image/*', 'video/mp4'] }, 'blob?accept=image/*&accept=video/mp4'],
		[{ accept: ['image/svg+xml'] }, 'blob?accept=image/svg%2Bxml'],
	]),
	...scopeCases(scope.identity, [
		[{ attr: 'handle' }, 'identity?attr=handle'],
		[{ attr: '*' }, 'identity?attr=*'],
	]),
	...scopeCases(scope.include, [
		[{ nsid: FOO }, `include?nsid=${FOO}`],
		[{ nsid: FOO, aud: AUD }, `include?nsid=${FOO}&aud=did:web:example.com%23service`],
	]),
	...scopeCases(scope.space, [
		[{ spaceType: '*', authority: '*' }, 'space?spaceType=*&authority=*'],
		[
			{
				spaceType: FOO,
				authority: 'did:plc:abc123',
				skey: 'default',
				collection: [FOO, BAR],
				action: ['read_self', 'create'],
				manage: ['update', 'delete'],
			},
			`space?spaceType=${FOO}&authority=did:plc:abc123&skey=default&collection=${FOO}&collection=${BAR}&action=read_self&action=create&manage=update&manage=delete`,
		],
	]),
])('builds $expected', ({ actual, options, expected }) => {
	expect(actual).toBe(expected);

	// and a server gets back what was put in
	const decoded = new URLSearchParams(actual.slice(actual.indexOf('?') + 1));
	for (const [key, value] of Object.entries(options)) {
		expect(decoded.getAll(key)).toEqual([value].flat());
	}
});
