import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { mstDiff, recordDiff } from './diff.ts';
import { InvalidMstKeyError } from './errors.ts';
import { NodeStore } from './node-store.ts';
import { NodeWalker } from './node-walker.ts';
import { NodeWrangler } from './node-wrangler.ts';
import { MSTNode } from './node.ts';
import { buildExclusionProof, buildInclusionProof } from './proof.ts';
import { LoggingBlockStore, MemoryBlockStore, OverlayBlockStore } from './stores.ts';

const VALUE_CID: CID.CidLink = {
	$link: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
};

const createTree = async () => {
	const store = new NodeStore(new MemoryBlockStore());
	const wrangler = new NodeWrangler(store);
	const emptyRoot = (await (await store.put(MSTNode.empty())).cid()).$link;
	return { store, wrangler, emptyRoot };
};

const countEntries = async (store: NodeStore, root: string): Promise<number> => {
	const walker = await NodeWalker.create(store, root);
	let count = 0;
	for await (const _ of walker.entries()) {
		count++;
	}
	return count;
};

// #region AT Protocol interop golden maps & edge cases

describe('MST interop known maps', () => {
	it('computes empty tree root CID', async () => {
		const { store, emptyRoot } = await createTree();
		expect(await countEntries(store, emptyRoot)).toBe(0);
		expect(emptyRoot).toBe('bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm');
	});

	it('computes trivial tree root CID', async () => {
		const { store, wrangler, emptyRoot } = await createTree();
		const root = await wrangler.putRecord(emptyRoot, 'com.example.record/3jqfcqzm3fo2j', VALUE_CID);

		expect(await countEntries(store, root)).toBe(1);
		expect(root).toBe('bafyreibj4lsc3aqnrvphp5xmrnfoorvru4wynt6lwidqbm2623a6tatzdu');
	});

	it('computes singlelayer2 tree root CID', async () => {
		const { store, wrangler, emptyRoot } = await createTree();
		const root = await wrangler.putRecord(emptyRoot, 'com.example.record/3jqfcqzm3fx2j', VALUE_CID);

		expect(await countEntries(store, root)).toBe(1);
		expect(await (await store.get(root)).height()).toBe(2);
		expect(root).toBe('bafyreih7wfei65pxzhauoibu3ls7jgmkju4bspy4t2ha2qdjnzqvoy33ai');
	});

	it('computes simple tree root CID', async () => {
		const { store, wrangler, emptyRoot } = await createTree();
		let root = emptyRoot;
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fp2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fr2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fs2j', VALUE_CID); // level 1
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3ft2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fc2j', VALUE_CID); // level 0

		expect(await countEntries(store, root)).toBe(5);
		expect(root).toBe('bafyreicmahysq4n6wfuxo522m6dpiy7z7qzym3dzs756t5n7nfdgccwq7m');
	});
});

describe('MST interop edge cases', () => {
	it('trims top of tree on delete', async () => {
		const l1root = 'bafyreifnqrwbk6ffmyaz5qtujqrzf5qmxf7cbxvgzktl4e3gabuxbtatv4';
		const l0root = 'bafyreie4kjuxbwkhzg2i5dljaswcroeih4dgiqq6pazcmunwt2byd725vi';

		const { store, wrangler, emptyRoot } = await createTree();
		let root = emptyRoot;
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fn2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fo2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fp2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fs2j', VALUE_CID); // level 1
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3ft2j', VALUE_CID); // level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fu2j', VALUE_CID); // level 0

		expect(await countEntries(store, root)).toBe(6);
		expect(await (await store.get(root)).height()).toBe(1);
		expect(root).toBe(l1root);

		root = await wrangler.deleteRecord(root, 'com.example.record/3jqfcqzm3fs2j');
		expect(await countEntries(store, root)).toBe(5);
		expect(await (await store.get(root)).height()).toBe(0);
		expect(root).toBe(l0root);
	});

	it('handles insertion and deletion that splits/merges two layers down', async () => {
		const l1root = 'bafyreiettyludka6fpgp33stwxfuwhkzlur6chs4d2v4nkmq2j3ogpdjem';
		const l2root = 'bafyreid2x5eqs4w4qxvc5jiwda4cien3gw2q6cshofxwnvv7iucrmfohpm';

		const { store, wrangler, emptyRoot } = await createTree();
		let root = emptyRoot;
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fo2j', VALUE_CID); // A; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fp2j', VALUE_CID); // B; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fr2j', VALUE_CID); // C; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fs2j', VALUE_CID); // D; level 1
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3ft2j', VALUE_CID); // E; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fz2j', VALUE_CID); // G; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fc2j', VALUE_CID); // H; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fd2j', VALUE_CID); // I; level 1
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4ff2j', VALUE_CID); // J; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fg2j', VALUE_CID); // K; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fh2j', VALUE_CID); // L; level 0

		expect(await countEntries(store, root)).toBe(11);
		expect(await (await store.get(root)).height()).toBe(1);
		expect(root).toBe(l1root);

		// insert F (level 2), pushing E out of G+H into a new node under D
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fx2j', VALUE_CID);
		expect(await countEntries(store, root)).toBe(12);
		expect(await (await store.get(root)).height()).toBe(2);
		expect(root).toBe(l2root);

		// delete F, merging E back with G+H
		root = await wrangler.deleteRecord(root, 'com.example.record/3jqfcqzm3fx2j');
		expect(await countEntries(store, root)).toBe(11);
		expect(await (await store.get(root)).height()).toBe(1);
		expect(root).toBe(l1root);
	});

	it('handles new layers that are two higher than existing', async () => {
		const l0root = 'bafyreidfcktqnfmykz2ps3dbul35pepleq7kvv526g47xahuz3rqtptmky';
		const l2root = 'bafyreiavxaxdz7o7rbvr3zg2liox2yww46t7g6hkehx4i4h3lwudly7dhy';
		const l2root2 = 'bafyreig4jv3vuajbsybhyvb7gggvpwh2zszwfyttjrj6qwvcsp24h6popu';

		const { store, wrangler, emptyRoot } = await createTree();
		let root = emptyRoot;
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3ft2j', VALUE_CID); // A; level 0
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fz2j', VALUE_CID); // C; level 0
		expect(await countEntries(store, root)).toBe(2);
		expect(await (await store.get(root)).height()).toBe(0);
		expect(root).toBe(l0root);

		// insert B (level 2)
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fx2j', VALUE_CID);
		expect(await countEntries(store, root)).toBe(3);
		expect(await (await store.get(root)).height()).toBe(2);
		expect(root).toBe(l2root);

		// remove B
		root = await wrangler.deleteRecord(root, 'com.example.record/3jqfcqzm3fx2j');
		expect(await countEntries(store, root)).toBe(2);
		expect(await (await store.get(root)).height()).toBe(0);
		expect(root).toBe(l0root);

		// insert B (level 2) and D (level 1)
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm3fx2j', VALUE_CID);
		root = await wrangler.putRecord(root, 'com.example.record/3jqfcqzm4fd2j', VALUE_CID);
		expect(await countEntries(store, root)).toBe(4);
		expect(await (await store.get(root)).height()).toBe(2);
		expect(root).toBe(l2root2);

		// remove D
		root = await wrangler.deleteRecord(root, 'com.example.record/3jqfcqzm4fd2j');
		expect(await countEntries(store, root)).toBe(3);
		expect(await (await store.get(root)).height()).toBe(2);
		expect(root).toBe(l2root);
	});

	it('is insertion-order independent', async () => {
		const { wrangler, emptyRoot } = await createTree();
		const keys = Array.from({ length: 200 }, (_, i) => `app.bsky.feed.post/${String(i).padStart(6, '0')}`);

		let forward = emptyRoot;
		for (const key of keys) {
			forward = await wrangler.putRecord(forward, key, VALUE_CID);
		}

		let reverse = emptyRoot;
		for (let i = keys.length - 1; i >= 0; i--) {
			reverse = await wrangler.putRecord(reverse, keys[i]!, VALUE_CID);
		}

		// deterministic stride permutation
		let permuted = emptyRoot;
		for (let i = 0; i < keys.length; i++) {
			permuted = await wrangler.putRecord(permuted, keys[(i * 73) % keys.length]!, VALUE_CID);
		}

		expect(reverse).toBe(forward);
		expect(permuted).toBe(forward);
	});
});

// #endregion

// #region MST interop allowable keys

describe('MST interop allowable keys', () => {
	it.each([
		'',
		'asdf',
		'nested/collection/asdf',
		'coll/',
		'/rkey',
		'coll/jalapeñoA',
		'coll/coöperative',
		'coll/abc💩',
		'coll/key$',
		'coll/key%',
		'coll/key(',
		'coll/key)',
		'coll/key+',
		'coll/key=',
		'coll/@handle',
		'coll/any space',
		'coll/#extra',
		'coll/number[3]',
		'coll/dHJ1ZQ==',
		'coll/"quote"',
		`coll/${'a'.repeat(1020)}`,
	])('rejects invalid key %j', async (key) => {
		const { wrangler, emptyRoot } = await createTree();
		await expect(wrangler.putRecord(emptyRoot, key, VALUE_CID)).rejects.toThrow(InvalidMstKeyError);
	});

	it.each([
		'coll/3jui7kd54zh2y',
		'coll/self',
		'coll/example.com',
		'com.example/rkey',
		'coll/~1.2-3_',
		'coll/dHJ1ZQ',
		'coll/pre:fix',
		'coll/_',
	])('allows valid key %j', async (key) => {
		const { wrangler, emptyRoot } = await createTree();
		await expect(wrangler.putRecord(emptyRoot, key, VALUE_CID)).resolves.toBeTypeOf('string');
	});
});

// #endregion

// #region golden atmst diff, proof, and inductive-proof vectors

describe('golden atmst diff and proof vectors', () => {
	// 7 keys with heights [0, 1, 0, 2, 0, 1, 0] forming a 3-level perfect binary tree
	const KEYS = ['k/00', 'k/02', 'k/04', 'k/39', 'k/40', 'k/48', 'k/49'] as const;

	// exact root CIDs computed by Python atmst for selected bitmask subsets of KEYS
	const GOLDEN_ROOTS: Record<number, string> = {
		0: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
		1: 'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
		7: 'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
		15: 'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
		42: 'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
		85: 'bafyreigcsrtj7zjqqiogiujm3fls6onxau3i6e7lbkkimn4c73qfeiulyy',
		119: 'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
		127: 'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
	};

	const GOLDEN_TRANSITIONS: Array<{
		name: string;
		a: number;
		b: number;
		created: string[];
		deleted: string[];
		proof: string[];
		inductiveProof: string[];
	}> = [
		{
			name: 'empty -> full 7-key tree (0 -> 127)',
			a: 0,
			b: 127,
			created: [
				'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
			deleted: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
			proof: [
				'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
			inductiveProof: [
				'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
		},
		{
			name: 'full 7-key tree -> empty (127 -> 0)',
			a: 127,
			b: 0,
			created: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
			deleted: [
				'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
			proof: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
			inductiveProof: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
		},
		{
			name: 'two-deep split inserting height-2 root (119 -> 127)',
			a: 119,
			b: 127,
			created: [
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
			],
			deleted: [
				'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
				'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
			],
			proof: ['bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa'],
			inductiveProof: [
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
			],
		},
		{
			name: 'two-deep merge deleting height-2 root (127 -> 119)',
			a: 127,
			b: 119,
			created: [
				'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
				'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
			],
			deleted: [
				'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
				'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
			],
			proof: ['bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu'],
			inductiveProof: [
				'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
				'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
			],
		},
		{
			name: 'disjoint alternating swap (85 -> 42)',
			a: 85,
			b: 42,
			created: [
				'bafyreia2fbzol3ivp5vgmil372qzbrq6p5lbv347dozj36vwmtm35yzyta',
				'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
				'bafyreicfm3pueddlt4mz5pkcezxdb3ddj5asrtvoqh2yxpb7mkkcxemmqy',
			],
			deleted: ['bafyreigcsrtj7zjqqiogiujm3fls6onxau3i6e7lbkkimn4c73qfeiulyy'],
			proof: [
				'bafyreia2fbzol3ivp5vgmil372qzbrq6p5lbv347dozj36vwmtm35yzyta',
				'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
				'bafyreicfm3pueddlt4mz5pkcezxdb3ddj5asrtvoqh2yxpb7mkkcxemmqy',
			],
			inductiveProof: [
				'bafyreia2fbzol3ivp5vgmil372qzbrq6p5lbv347dozj36vwmtm35yzyta',
				'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
				'bafyreicfm3pueddlt4mz5pkcezxdb3ddj5asrtvoqh2yxpb7mkkcxemmqy',
			],
		},
		{
			name: 'inversion needs extra block beyond created U proof (1 -> 7)',
			a: 1,
			b: 7,
			created: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
			],
			deleted: [],
			proof: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
			],
			inductiveProof: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
		},
		{
			name: 'multi-level inversion needs extra block beyond created U proof (1 -> 15)',
			a: 1,
			b: 15,
			created: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
			],
			deleted: [],
			proof: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
			],
			inductiveProof: [
				'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
				'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
				'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			],
		},
	];

	const buildGoldenTrees = async () => {
		const values = await Promise.all(
			KEYS.map(async (k) =>
				CID.toCidLink(await CID.create(0x71, CBOR.encode({ $type: 'mst-test-data', value_for: k }))),
			),
		);

		const blocks = new MemoryBlockStore();
		const store = new NodeStore(blocks);
		const wrangler = new NodeWrangler(store);
		const emptyRoot = (await (await store.put(MSTNode.empty())).cid()).$link;

		const roots = new Map<number, string>();
		for (const mask of Object.keys(GOLDEN_ROOTS).map(Number)) {
			let root = emptyRoot;
			for (let bit = 0; bit < KEYS.length; bit++) {
				if ((mask >> bit) & 1) {
					root = await wrangler.putRecord(root, KEYS[bit]!, values[bit]!);
				}
			}
			roots.set(mask, root);
		}

		return { blocks, store, roots };
	};

	it('reproduces exact atmst root CIDs', async () => {
		const { roots } = await buildGoldenTrees();

		for (const [mask, expectedRoot] of Object.entries(GOLDEN_ROOTS)) {
			expect(roots.get(Number(mask)), `tree ${mask}`).toBe(expectedRoot);
		}
	});

	it.each(GOLDEN_TRANSITIONS)('$name', async ({ a, b, created, deleted, proof, inductiveProof }) => {
		const { blocks, store, roots } = await buildGoldenTrees();
		const rootA = roots.get(a)!;
		const rootB = roots.get(b)!;

		const [createdNodes, deletedNodes] = await mstDiff(store, rootA, rootB);
		expect(createdNodes).toEqual(new Set(created));
		expect(deletedNodes).toEqual(new Set(deleted));

		const deltas = await Array.fromAsync(recordDiff(store, createdNodes, deletedNodes));
		deltas.sort((x, y) => +(x.path > y.path) - +(x.path < y.path));

		// inclusion / exclusion proofs
		const proofNodes = new Set<string>();
		for (const delta of deltas) {
			const p =
				delta.laterValue === null
					? await buildExclusionProof(store, rootB, delta.path)
					: await buildInclusionProof(store, rootB, delta.path);
			for (const cid of p) {
				proofNodes.add(cid);
			}
		}
		expect(proofNodes).toEqual(new Set(proof));

		// inductive proof nodes (reverse replay B -> A)
		const logging = new LoggingBlockStore(blocks);
		const overlay = new OverlayBlockStore(new MemoryBlockStore(), logging);
		const invWrangler = new NodeWrangler(new NodeStore(overlay));

		let currentRoot = rootB;
		for (let i = deltas.length - 1; i >= 0; i--) {
			const delta = deltas[i]!;
			if (delta.priorValue === null) {
				currentRoot = await invWrangler.deleteRecord(currentRoot, delta.path);
			} else {
				currentRoot = await invWrangler.putRecord(currentRoot, delta.path, delta.priorValue);
			}
		}

		expect(currentRoot).toBe(rootA);
		expect(logging.accessed).toEqual(new Set(inductiveProof));
	});
});

// #endregion
