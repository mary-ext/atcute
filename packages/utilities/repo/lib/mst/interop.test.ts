import type { CidLink } from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import commitProofs from '../_test-util/fixtures/commit-proofs.json' with { type: 'json' };
import { FACTORIES, VALUE_CID, permutations } from '../_test-util/mst.ts';
import { BlockMap } from '../storage.ts';

import type { MstWriteOp } from './types.ts';

describe.each(FACTORIES)('$name', (factory) => {
	it.each<[name: string, height: number, keys: string[], root: string]>([
		['empty', 0, [], 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
		[
			'trivial',
			0,
			['com.example.record/3jqfcqzm3fo2j'],
			'bafyreibj4lsc3aqnrvphp5xmrnfoorvru4wynt6lwidqbm2623a6tatzdu',
		],
		[
			'singlelayer2',
			2,
			['com.example.record/3jqfcqzm3fx2j'],
			'bafyreih7wfei65pxzhauoibu3ls7jgmkju4bspy4t2ha2qdjnzqvoy33ai',
		],
		[
			'simple',
			1,
			[
				'com.example.record/3jqfcqzm3fp2j',
				'com.example.record/3jqfcqzm3fr2j',
				'com.example.record/3jqfcqzm3fs2j',
				'com.example.record/3jqfcqzm3ft2j',
				'com.example.record/3jqfcqzm4fc2j',
			],
			'bafyreicmahysq4n6wfuxo522m6dpiy7z7qzym3dzs756t5n7nfdgccwq7m',
		],
	])('computes the root CID of the %s tree', async (_name, height, keys, root) => {
		const tree = await factory.empty().apply(keys.map((key) => ({ action: 'set', key, value: VALUE_CID })));

		expect(tree.root.$link).toBe(root);
		expect((await tree.nodes())[0]!.height).toBe(height);
		expect((await tree.entries()).map(([key]) => key)).toEqual(keys);
		for (const key of keys) {
			expect((await tree.get(key))?.$link).toBe(VALUE_CID.$link);
		}
		await tree.verify();
	});

	it('trims top of tree on delete', async () => {
		const l1root = 'bafyreifnqrwbk6ffmyaz5qtujqrzf5qmxf7cbxvgzktl4e3gabuxbtatv4';
		const l0root = 'bafyreie4kjuxbwkhzg2i5dljaswcroeih4dgiqq6pazcmunwt2byd725vi';

		let tree = await factory.empty().apply([
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fn2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fo2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fp2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fs2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3ft2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fu2j', value: VALUE_CID },
		]);

		expect(await tree.entries()).toHaveLength(6);
		expect((await tree.nodes())[0]!.height).toBe(1);
		expect(tree.root.$link).toBe(l1root);

		tree = await tree.delete('com.example.record/3jqfcqzm3fs2j');
		expect(await tree.entries()).toHaveLength(5);
		expect((await tree.nodes())[0]!.height).toBe(0);
		expect(tree.root.$link).toBe(l0root);
		await tree.verify();
	});

	it('handles insertion and deletion that splits/merges two layers down', async () => {
		const l1root = 'bafyreiettyludka6fpgp33stwxfuwhkzlur6chs4d2v4nkmq2j3ogpdjem';
		const l2root = 'bafyreid2x5eqs4w4qxvc5jiwda4cien3gw2q6cshofxwnvv7iucrmfohpm';

		let tree = await factory
			.empty()
			.apply(
				[
					'com.example.record/3jqfcqzm3fo2j',
					'com.example.record/3jqfcqzm3fp2j',
					'com.example.record/3jqfcqzm3fr2j',
					'com.example.record/3jqfcqzm3fs2j',
					'com.example.record/3jqfcqzm3ft2j',
					'com.example.record/3jqfcqzm3fz2j',
					'com.example.record/3jqfcqzm4fc2j',
					'com.example.record/3jqfcqzm4fd2j',
					'com.example.record/3jqfcqzm4ff2j',
					'com.example.record/3jqfcqzm4fg2j',
					'com.example.record/3jqfcqzm4fh2j',
				].map((key) => ({ action: 'set' as const, key, value: VALUE_CID })),
			);

		expect(await tree.entries()).toHaveLength(11);
		expect(tree.root.$link).toBe(l1root);

		tree = await tree.set('com.example.record/3jqfcqzm3fx2j', VALUE_CID);
		expect(await tree.entries()).toHaveLength(12);
		expect(tree.root.$link).toBe(l2root);
		await tree.verify();

		tree = await tree.delete('com.example.record/3jqfcqzm3fx2j');
		expect(await tree.entries()).toHaveLength(11);
		expect(tree.root.$link).toBe(l1root);
		await tree.verify();
	});

	it('handles new layers that are two higher than existing', async () => {
		const l0root = 'bafyreidfcktqnfmykz2ps3dbul35pepleq7kvv526g47xahuz3rqtptmky';
		const l2root = 'bafyreiavxaxdz7o7rbvr3zg2liox2yww46t7g6hkehx4i4h3lwudly7dhy';
		const l2root2 = 'bafyreig4jv3vuajbsybhyvb7gggvpwh2zszwfyttjrj6qwvcsp24h6popu';

		let tree = await factory.empty().apply([
			{ action: 'set', key: 'com.example.record/3jqfcqzm3ft2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fz2j', value: VALUE_CID },
		]);
		expect(tree.root.$link).toBe(l0root);

		tree = await tree.set('com.example.record/3jqfcqzm3fx2j', VALUE_CID);
		expect(tree.root.$link).toBe(l2root);
		await tree.verify();

		tree = await tree.delete('com.example.record/3jqfcqzm3fx2j');
		expect(tree.root.$link).toBe(l0root);

		tree = await tree.apply([
			{ action: 'set', key: 'com.example.record/3jqfcqzm3fx2j', value: VALUE_CID },
			{ action: 'set', key: 'com.example.record/3jqfcqzm4fd2j', value: VALUE_CID },
		]);
		expect(tree.root.$link).toBe(l2root2);
		await tree.verify();

		tree = await tree.delete('com.example.record/3jqfcqzm4fd2j');
		expect(tree.root.$link).toBe(l2root);
		await tree.verify();
	});

	it('is insertion-order independent', async () => {
		const keys = Array.from({ length: 200 }, (_, i) => `app.bsky.feed.post/${String(i).padStart(6, '0')}`);

		const forward = await factory
			.empty()
			.apply(keys.map((key) => ({ action: 'set', key, value: VALUE_CID })));
		const reverse = await factory
			.empty()
			.apply(keys.toReversed().map((key) => ({ action: 'set', key, value: VALUE_CID })));
		const permuted = await factory
			.empty()
			.apply(keys.map((_, i) => ({ action: 'set', key: keys[(i * 73) % keys.length]!, value: VALUE_CID })));

		expect(reverse.root.$link).toBe(forward.root.$link);
		expect(permuted.root.$link).toBe(forward.root.$link);
		await forward.verify();
	});

	describe('commit proofs', () => {
		it.each(commitProofs)(
			'$comment',
			async ({ leafValue, keys, adds, dels, rootBeforeCommit, rootAfterCommit, blocksInProof }) => {
				const leaf: CidLink = { $link: leafValue };

				const before = await factory.empty().apply(keys.map((key) => ({ action: 'set', key, value: leaf })));
				expect(before.root.$link).toBe(rootBeforeCommit);

				const after = await before.apply([
					...adds.map((key) => ({ action: 'set' as const, key, value: leaf })),
					...dels.map((key) => ({ action: 'delete' as const, key })),
				]);
				expect(after.root.$link).toBe(rootAfterCommit);

				const proofBlocks = new BlockMap();
				for (const key of [...adds, ...dels]) {
					const cov = await after.coveringProof(key);
					for (const [cid, bytes] of cov.entries()) {
						proofBlocks.set(cid, bytes);
					}
				}

				expect([...proofBlocks.cids()].map((c) => c.$link).toSorted()).toEqual(blocksInProof.toSorted());

				// every permutation of inverse ops must succeed using ONLY proofBlocks
				const inverseOps: MstWriteOp[] = [
					...adds.map((key) => ({ action: 'delete' as const, key })),
					...dels.map((key) => ({ action: 'set' as const, key, value: leaf })),
				];

				for (const perm of permutations(inverseOps)) {
					const inverted = await factory.open(proofBlocks, after.root).apply(perm);
					expect(inverted.root.$link).toBe(rootBeforeCommit);
				}
			},
		);
	});
});
