/**
 * generates minimized UAX #29 DFA and compact UTF-16 lookup tables from UCD data files.
 *
 * to update Unicode version:
 *
 * 1. download new UCD files from https://www.unicode.org/Public/UCD/latest/ucd/
 *
 *    - GraphemeBreakProperty.txt
 *    - DerivedCoreProperties.txt
 *    - emoji/emoji-data.txt
 *    - auxiliary/GraphemeBreakTest.txt
 * 2. place them in data/
 * 3. run: node generate.js
 */

import { readFileSync, writeFileSync } from 'node:fs';

const MAX_CP = 0x110000;

// #region property definitions

// properties 0..3 (OTHER, HANGUL_LV, HANGUL_LVT, CONTROL) form the "simple" set: no pair of them
// ever joins, so the 4-wide parallel BMP fast path can check `(p0 | p1 | p2 | p3) <= 3` directly.
const PROPS = [
	'OTHER',
	'HANGUL_LV',
	'HANGUL_LVT',
	'CONTROL',
	'BOTH_EXTEND_ICB_EXTEND',
	'BOTH_EXTEND_ICB_LINKER',
	'BOTH_ZWJ_ICB_EXTEND',
	'CR',
	'EXTEND',
	'EXTENDED_PICTOGRAPHIC',
	'HANGUL_L',
	'HANGUL_V',
	'HANGUL_T',
	'ICB_CONSONANT',
	'ICB_EXTEND',
	'ICB_LINKER',
	'LF',
	'PREPEND',
	'REGIONAL_INDICATOR',
	'SPACINGMARK',
	'ZWJ',
];

const PROP_INDEX = Object.fromEntries(PROPS.map((name, i) => [name, i]));

// which UCD files and property names map to which enum value
const SOURCES = [
	{ prop: 'CONTROL', file: 'data/GraphemeBreakProperty.txt', name: 'Control' },
	{ prop: 'CR', file: 'data/GraphemeBreakProperty.txt', name: 'CR' },
	{ prop: 'EXTEND', file: 'data/GraphemeBreakProperty.txt', name: 'Extend' },
	{ prop: 'EXTENDED_PICTOGRAPHIC', file: 'data/emoji-data.txt', name: 'Extended_Pictographic' },
	{ prop: 'HANGUL_L', file: 'data/GraphemeBreakProperty.txt', name: 'L' },
	{ prop: 'HANGUL_V', file: 'data/GraphemeBreakProperty.txt', name: 'V' },
	{ prop: 'HANGUL_T', file: 'data/GraphemeBreakProperty.txt', name: 'T' },
	{ prop: 'HANGUL_LV', file: 'data/GraphemeBreakProperty.txt', name: 'LV' },
	{ prop: 'HANGUL_LVT', file: 'data/GraphemeBreakProperty.txt', name: 'LVT' },
	{ prop: 'ICB_CONSONANT', file: 'data/DerivedCoreProperties.txt', name: 'InCB', subname: 'Consonant' },
	{ prop: 'ICB_EXTEND', file: 'data/DerivedCoreProperties.txt', name: 'InCB', subname: 'Extend' },
	{ prop: 'ICB_LINKER', file: 'data/DerivedCoreProperties.txt', name: 'InCB', subname: 'Linker' },
	{ prop: 'LF', file: 'data/GraphemeBreakProperty.txt', name: 'LF' },
	{ prop: 'PREPEND', file: 'data/GraphemeBreakProperty.txt', name: 'Prepend' },
	{ prop: 'REGIONAL_INDICATOR', file: 'data/GraphemeBreakProperty.txt', name: 'Regional_Indicator' },
	{ prop: 'SPACINGMARK', file: 'data/GraphemeBreakProperty.txt', name: 'SpacingMark' },
	{ prop: 'ZWJ', file: 'data/GraphemeBreakProperty.txt', name: 'ZWJ' },
];

// #endregion

// #region UCD parsing

/** parses a UCD file and calls cb(lower, upper, propName, subName) for each entry */
const parseUcdFile = (path, cb) => {
	const text = readFileSync(path, 'utf-8');

	for (const line of text.split('\n')) {
		const commentIdx = line.indexOf('#');
		const content = (commentIdx >= 0 ? line.slice(0, commentIdx) : line).trim();
		if (!content) {
			continue;
		}

		const fields = content.split(';').map((f) => f.trim());
		if (fields.length < 2) {
			continue;
		}

		const range = fields[0];
		const propName = fields[1];
		const subName = fields[2] || null;

		let lower, upper;
		const dotDot = range.indexOf('..');
		if (dotDot >= 0) {
			lower = parseInt(range.slice(0, dotDot), 16);
			upper = parseInt(range.slice(dotDot + 2), 16);
		} else {
			lower = upper = parseInt(range, 16);
		}

		cb(lower, upper, propName, subName);
	}
};

// allocate property array, initialize to "unset"
const UNSET = PROPS.length;
const rawProps = new Uint8Array(MAX_CP).fill(UNSET);

// conflict resolution: some codepoints have multiple properties
const resolveConflict = (cp, existing, incoming) => {
	const a = PROPS[existing];
	const b = PROPS[incoming];
	const pair = [a, b].toSorted().join('+');

	switch (pair) {
		case 'EXTEND+ICB_EXTEND': {
			return PROP_INDEX['BOTH_EXTEND_ICB_EXTEND'];
		}
		case 'EXTEND+ICB_LINKER': {
			return PROP_INDEX['BOTH_EXTEND_ICB_LINKER'];
		}
		case 'ICB_EXTEND+ZWJ': {
			return PROP_INDEX['BOTH_ZWJ_ICB_EXTEND'];
		}
		default: {
			throw new Error(`unhandled conflict at U+${cp.toString(16).padStart(4, '0')}: ${a} + ${b}`);
		}
	}
};

// known property names that we intentionally ignore from each file
const IGNORED_PROPS = {
	'data/GraphemeBreakProperty.txt': new Set(),
	'data/DerivedCoreProperties.txt': new Set([
		'Alphabetic',
		'Lowercase',
		'Uppercase',
		'Cased',
		'Case_Ignorable',
		'Changes_When_Lowercased',
		'Changes_When_Uppercased',
		'Changes_When_Titlecased',
		'Changes_When_Casefolded',
		'Changes_When_Casemapped',
		'ID_Start',
		'ID_Continue',
		'XID_Start',
		'XID_Continue',
		'Default_Ignorable_Code_Point',
		'Grapheme_Extend',
		'Grapheme_Base',
		'Grapheme_Link',
		'Math',
		'Modifier_Combining_Mark',
		'Indic_Conjunct_Break',
	]),
	'data/emoji-data.txt': new Set([
		'Emoji',
		'Emoji_Presentation',
		'Emoji_Modifier',
		'Emoji_Modifier_Base',
		'Emoji_Component',
		'Basic_Emoji',
		'Emoji_Keycap_Sequence',
		'RGI_Emoji_Modifier_Sequence',
		'RGI_Emoji_Flag_Sequence',
		'RGI_Emoji_Tag_Sequence',
		'RGI_Emoji_ZWJ_Sequence',
		'RGI_Emoji',
	]),
};

{
	const parsed = new Set();
	const matchedSources = new Set();
	const unknownProps = new Map();

	for (const src of SOURCES) {
		if (parsed.has(src.file)) {
			continue;
		}
		parsed.add(src.file);

		const ignored = IGNORED_PROPS[src.file] ?? new Set();

		parseUcdFile(src.file, (lower, upper, propName, subName) => {
			let matched = false;
			for (const s of SOURCES) {
				if (s.file !== src.file || s.name !== propName) {
					continue;
				}
				if (s.subname && s.subname !== subName) {
					continue;
				}

				matched = true;
				matchedSources.add(s);
				const propIdx = PROP_INDEX[s.prop];
				for (let cp = lower; cp <= upper; cp++) {
					if (rawProps[cp] !== UNSET && rawProps[cp] !== propIdx) {
						rawProps[cp] = resolveConflict(cp, rawProps[cp], propIdx);
					} else {
						rawProps[cp] = propIdx;
					}
				}
				break;
			}

			if (!matched && !ignored.has(propName)) {
				const key = subName ? `${propName};${subName}` : propName;
				if (!unknownProps.has(src.file)) {
					unknownProps.set(src.file, new Set());
				}
				unknownProps.get(src.file).add(key);
			}
		});
	}

	// fail-closed: detect unknown properties that may need handling
	if (unknownProps.size > 0) {
		for (const [file, unknown] of unknownProps) {
			process.stderr.write(`WARNING: unknown properties in ${file}: ${[...unknown].join(', ')}\n`);
		}
		throw new Error(`unknown properties found in input files — update SOURCES or IGNORED_PROPS`);
	}

	// detect SOURCES entries that matched nothing (stale or renamed)
	for (const src of SOURCES) {
		if (!matchedSources.has(src)) {
			const name = src.subname ? `${src.name};${src.subname}` : src.name;
			process.stderr.write(`WARNING: SOURCES entry matched nothing: ${src.prop} (${name} in ${src.file})\n`);
		}
	}
}

for (let i = 0; i < MAX_CP; i++) {
	if (rawProps[i] === UNSET) {
		rawProps[i] = PROP_INDEX['OTHER'];
	}
}

// #endregion

// #region UAX #29 DFA construction and minimization

const propCounts = new Uint32Array(PROPS.length);
for (let i = 0; i < MAX_CP; i++) {
	propCounts[rawProps[i]]++;
}

// drop unused property combinations (e.g. standalone ZWJ / ICB_EXTEND / ICB_LINKER when all their
// codepoints overlap with Extend or ICB_Extend), preserving 0..3 as the simple set
const activeProps = PROPS.map((_, i) => i).filter((i) => propCounts[i] > 0);
const propRemap = new Int8Array(PROPS.length).fill(-1);
for (let i = 0; i < activeProps.length; i++) {
	propRemap[activeProps[i]] = i;
}

const SIMPLE_PROPS = [
	PROP_INDEX['OTHER'],
	PROP_INDEX['HANGUL_LV'],
	PROP_INDEX['HANGUL_LVT'],
	PROP_INDEX['CONTROL'],
];
for (let i = 0; i < SIMPLE_PROPS.length; i++) {
	if (activeProps[i] !== SIMPLE_PROPS[i]) {
		throw new Error(`expected active prop ${i} to be ${PROPS[SIMPLE_PROPS[i]]}`);
	}
}

const P = PROP_INDEX;
const isExtend = (p) => p === P.EXTEND || p === P.BOTH_EXTEND_ICB_EXTEND || p === P.BOTH_EXTEND_ICB_LINKER;
const isZwj = (p) => p === P.ZWJ || p === P.BOTH_ZWJ_ICB_EXTEND;
const isIcbExtend = (p) =>
	p === P.ICB_EXTEND || p === P.BOTH_ZWJ_ICB_EXTEND || p === P.BOTH_EXTEND_ICB_EXTEND;
const isIcbLinker = (p) => p === P.ICB_LINKER || p === P.BOTH_EXTEND_ICB_LINKER;
const isExtZwjSp = (p) => isExtend(p) || isZwj(p) || p === P.SPACINGMARK;

/** reference UAX #29 step function on (p0, gb11, gb12_13, gb9c) */
const stepUax29 = (stateKey, p1) => {
	if (stateKey === 'SOT') {
		// GB1: sot ÷ Any
		return { next: `${p1},0,0,0`, brk: 1 };
	}

	const [p0, gb11In, gb12In, gb9cIn] = stateKey.split(',').map(Number);

	// GB11: Extended_Pictographic Extend* ZWJ × Extended_Pictographic
	let gb11 = 0;
	if (!gb11In) {
		if (p0 === P.EXTENDED_PICTOGRAPHIC && (isZwj(p1) || isExtend(p1))) {
			gb11 = 1;
		}
	} else {
		if (isZwj(p0) && p1 === P.EXTENDED_PICTOGRAPHIC) {
			gb11 = 1;
		} else if ((isExtend(p0) || p0 === P.EXTENDED_PICTOGRAPHIC) && (isExtend(p1) || isZwj(p1))) {
			gb11 = 1;
		}
	}

	// GB12/GB13: sot (RI RI)* RI × RI
	let gb12 = !gb12In && p0 === P.REGIONAL_INDICATOR && p1 === P.REGIONAL_INDICATOR ? 1 : 0;

	// GB9c: InCB=Consonant [InCB=Extend InCB=Linker]* InCB=Linker [InCB=Extend InCB=Linker]* × InCB=Consonant
	let gb9c;
	if (gb9cIn === 0) {
		gb9c = p0 === P.ICB_CONSONANT ? 1 : 0;
	} else if (isIcbExtend(p0)) {
		gb9c = gb9cIn === 3 ? 3 : 2;
	} else if (isIcbLinker(p0)) {
		gb9c = 3;
	} else {
		gb9c = p0 === P.ICB_CONSONANT ? 1 : 0;
	}

	let dontBreak = false;
	switch (p0) {
		case P.CR: {
			// GB3: CR × LF
			dontBreak = p1 === P.LF;
			break;
		}
		case P.LF:
		case P.CONTROL: {
			// GB4: (Control | CR | LF) ÷
			dontBreak = false;
			break;
		}
		case P.PREPEND: {
			// GB9b: Prepend × (except GB5: ÷ (Control | CR | LF))
			dontBreak = p1 !== P.CR && p1 !== P.LF && p1 !== P.CONTROL;
			break;
		}
		case P.HANGUL_L: {
			// GB6: L × (L | V | LV | LVT)
			dontBreak =
				p1 === P.HANGUL_L || p1 === P.HANGUL_V || p1 === P.HANGUL_LV || p1 === P.HANGUL_LVT || isExtZwjSp(p1);
			break;
		}
		case P.HANGUL_V:
		case P.HANGUL_LV: {
			// GB7: (LV | V) × (V | T)
			dontBreak = p1 === P.HANGUL_V || p1 === P.HANGUL_T || isExtZwjSp(p1);
			break;
		}
		case P.HANGUL_T:
		case P.HANGUL_LVT: {
			// GB8: (LVT | T) × T
			dontBreak = p1 === P.HANGUL_T || isExtZwjSp(p1);
			break;
		}
		default: {
			// GB9/GB9a: × (Extend | ZWJ | SpacingMark)
			dontBreak = isExtZwjSp(p1);
			break;
		}
	}

	const noBreak =
		dontBreak ||
		(gb9c === 3 && p1 === P.ICB_CONSONANT) ||
		(gb11 !== 0 && isZwj(p0) && p1 === P.EXTENDED_PICTOGRAPHIC) ||
		gb12 !== 0;

	if (!noBreak) {
		gb11 = 0;
		gb12 = 0;
	}

	return { next: `${p1},${gb11},${gb12},${gb9c}`, brk: noBreak ? 0 : 1 };
};

// explore all reachable states
const visited = new Map([['SOT', 0]]);
const queue = ['SOT'];
const rawTransitions = [];

while (queue.length > 0) {
	const stateKey = queue.shift();
	const sid = visited.get(stateKey);
	const row = [];

	for (const p of activeProps) {
		const { next, brk } = stepUax29(stateKey, p);
		if (!visited.has(next)) {
			visited.set(next, visited.size);
			queue.push(next);
		}
		row.push({ next: visited.get(next), brk });
	}

	rawTransitions[sid] = row;
}

// Moore minimization of the Mealy machine (transitions emit brk in {0, 1})
let group = new Int32Array(visited.size);
{
	const sigMap = new Map();
	for (let s = 0; s < visited.size; s++) {
		const sig = rawTransitions[s].map((t) => t.brk).join('');
		if (!sigMap.has(sig)) {
			sigMap.set(sig, sigMap.size);
		}
		group[s] = sigMap.get(sig);
	}
}

while (true) {
	const nextGroup = new Int32Array(visited.size);
	const sigMap = new Map();
	for (let s = 0; s < visited.size; s++) {
		const sig = rawTransitions[s].map((t) => `${t.brk}:${group[t.next]}`).join(',');
		if (!sigMap.has(sig)) {
			sigMap.set(sig, sigMap.size);
		}
		nextGroup[s] = sigMap.get(sig);
	}
	if (nextGroup.every((g, i) => g === group[i])) {
		break;
	}
	group = nextGroup;
}

const numStates = Math.max(...group) + 1;
const numProps = activeProps.length;
// even stride so state offsets (state * dfaStride) always leave bit 0 free for is_break
const dfaStride = numProps + (numProps & 1);

if (numStates * dfaStride > 256) {
	throw new Error(`DFA too large for uint8_t packing (${numStates} * ${dfaStride} > 256)`);
}

const minDfa = Array.from({ length: numStates }, () => Array.from({ length: numProps }));
for (let s = 0; s < visited.size; s++) {
	const gs = group[s];
	for (let pi = 0; pi < numProps; pi++) {
		const t = rawTransitions[s][pi];
		minDfa[gs][pi] = { next: group[t.next], brk: t.brk };
	}
}

// order states so:
// - state 0 is SOT (which merges with CONTROL/LF)
// - "safe" states come first: states that unconditionally break before every simple prop (0..3)
//   and every non-CR Latin-1 prop (LF, EXTENDED_PICTOGRAPHIC for U+00A9/U+00AE)
// - remaining states (CR, PREPEND, HANGUL_L, EP_ZWJ) come last
const origSot = group[0];
const lfProp = propRemap[P.LF];
const epProp = propRemap[P.EXTENDED_PICTOGRAPHIC];
const safeTargetProps = [0, 1, 2, 3, lfProp, epProp];
const isSafeState = (gs) => safeTargetProps.every((p) => minDfa[gs][p].brk === 1);

const safeStates = [origSot];
const unsafeStates = [];
for (let gs = 0; gs < numStates; gs++) {
	if (gs === origSot) {
		continue;
	}
	if (isSafeState(gs)) {
		safeStates.push(gs);
	} else {
		unsafeStates.push(gs);
	}
}

const stateOrder = [...safeStates, ...unsafeStates];
const stateRemap = new Int32Array(numStates);
for (let i = 0; i < stateOrder.length; i++) {
	stateRemap[stateOrder[i]] = i;
}

const dfa = new Uint8Array(numStates * dfaStride);
for (let newS = 0; newS < numStates; newS++) {
	const oldS = stateOrder[newS];
	for (let pi = 0; pi < numProps; pi++) {
		const t = minDfa[oldS][pi];
		dfa[newS * dfaStride + pi] = (stateRemap[t.next] * dfaStride) | t.brk;
	}
}

const SAFE_STATE_LIMIT = safeStates.length * dfaStride;
const DFA_OTHER_STATE = dfa[0] & 0xfe;

// exhaustively verify the fast-path invariants relied on by grapheme.c
for (let cp = 0x20; cp <= 0x7e; cp++) {
	if (propRemap[rawProps[cp]] !== 0) {
		throw new Error(`printable ASCII invariant violated at U+${cp.toString(16).padStart(4, '0')}`);
	}
}
for (let s = 0; s < safeStates.length; s++) {
	for (const p of safeTargetProps) {
		const entry = dfa[s * dfaStride + p];
		const sotEntry = dfa[p];
		if ((entry & 1) !== 1) {
			throw new Error(`safe-state invariant violated: state ${s} did not break on prop ${p}`);
		}
		if ((entry & 0xfe) !== (sotEntry & 0xfe)) {
			throw new Error(`safe-state invariant violated: next state for prop ${p} depends on prev state`);
		}
		if ((entry & 0xfe) >= SAFE_STATE_LIMIT) {
			throw new Error(`safe-state invariant violated: next state for prop ${p} is unsafe`);
		}
	}
}

// exhaustively verify every SIMD range scanned without table lookups in grapheme.c
for (let cp = 0; cp <= 0x02ff; cp++) {
	if (cp === 0x0d) {
		continue;
	}
	const p = propRemap[rawProps[cp]];
	if (!safeTargetProps.includes(p)) {
		throw new Error(
			`Latin SIMD range invariant violated at U+${cp.toString(16).padStart(4, '0')}: prop=${p}`,
		);
	}
}

for (let cp = 0x3000; cp <= 0xa66e; cp++) {
	if ((cp >= 0x302a && cp <= 0x302f) || (cp >= 0x3099 && cp <= 0x309a)) {
		continue;
	}
	const p = propRemap[rawProps[cp]];
	if (!safeTargetProps.includes(p)) {
		throw new Error(`CJK SIMD range invariant violated at U+${cp.toString(16).padStart(4, '0')}: prop=${p}`);
	}
}

for (let cp = 0xac00; cp <= 0xd7a3; cp++) {
	const p = propRemap[rawProps[cp]];
	if (!safeTargetProps.includes(p)) {
		throw new Error(
			`Hangul SIMD range invariant violated at U+${cp.toString(16).padStart(4, '0')}: prop=${p}`,
		);
	}
}

// #endregion

// #region UTF-16 lookup table compression

// sentinel property stored in the BMP table for UTF-16 surrogates (0xD800..0xDFFF) so the 4-wide
// BMP fast path rejects surrogates automatically without a separate range check
const PROP_SURROGATE = numProps;

const compactProps = new Uint8Array(MAX_CP);
for (let i = 0; i < MAX_CP; i++) {
	compactProps[i] = propRemap[rawProps[i]];
}
for (let i = 0xd800; i <= 0xdfff; i++) {
	compactProps[i] = PROP_SURROGATE;
}

/** builds a two-stage table with exact substring dedup and suffix-prefix overlap */
const buildOverlappedTwoStage = (data, shift) => {
	const blockSize = 1 << shift;
	const numBlocks = data.length >> shift;
	const major = new Uint16Array(numBlocks);
	const minor = [];

	for (let i = 0; i < numBlocks; i++) {
		const block = data.subarray(i << shift, (i + 1) << shift);

		let found = -1;
		search: for (let j = 0; j + blockSize <= minor.length; j++) {
			for (let k = 0; k < blockSize; k++) {
				if (minor[j + k] !== block[k]) {
					continue search;
				}
			}
			found = j;
			break;
		}

		if (found >= 0) {
			major[i] = found;
		} else {
			let overlap = Math.min(minor.length, blockSize - 1);
			while (overlap > 0) {
				let matches = true;
				for (let k = 0; k < overlap; k++) {
					if (minor[minor.length - overlap + k] !== block[k]) {
						matches = false;
						break;
					}
				}
				if (matches) {
					break;
				}
				overlap--;
			}

			major[i] = minor.length - overlap;
			for (let k = overlap; k < blockSize; k++) {
				minor.push(block[k]);
			}
		}
	}

	return { major, minor: new Uint8Array(minor) };
};

/**
 * builds a compact 3-stage (10/5/5) lookup table for astral codepoints (0x10000..0x10FFFF). the 10/5/5 bit
 * split aligns with UTF-16 surrogate pairs so grapheme.c can index directly with `(hi & 0x3FF)`, `(lo >> 5) &
 * 31`, and `lo & 31` without decoding the scalar value.
 */
const buildAstralThreeStage = (astral) => {
	const s3Map = new Map();
	const s3 = [];
	const mid = new Uint8Array(astral.length >> 5);

	for (let i = 0; i < astral.length >> 5; i++) {
		const block = astral.subarray(i << 5, (i + 1) << 5);
		const key = block.join(',');
		if (!s3Map.has(key)) {
			const idx = s3.length >> 5;
			if (idx > 0xff) {
				throw new Error(`astral stage 3 overflow (${idx} blocks > 256)`);
			}
			s3Map.set(key, idx);
			for (let k = 0; k < 32; k++) {
				s3.push(block[k]);
			}
		}
		mid[i] = s3Map.get(key);
	}

	const s2Map = new Map();
	const s2 = [];
	const s1 = new Uint8Array(mid.length >> 5);

	for (let i = 0; i < mid.length >> 5; i++) {
		const block = mid.subarray(i << 5, (i + 1) << 5);
		const key = block.join(',');
		if (!s2Map.has(key)) {
			const idx = s2.length >> 5;
			if (idx > 0xff) {
				throw new Error(`astral stage 2 overflow (${idx} blocks > 256)`);
			}
			s2Map.set(key, idx);
			for (let k = 0; k < 32; k++) {
				s2.push(block[k]);
			}
		}
		s1[i] = s2Map.get(key);
	}

	return { s1, s2: new Uint8Array(s2), s3: new Uint8Array(s3) };
};

const bmp = buildOverlappedTwoStage(compactProps.subarray(0, 0x10000), 6);
const astral = buildAstralThreeStage(compactProps.subarray(0x10000, MAX_CP));

// verify round-trip of every codepoint through the compressed tables
for (let cp = 0; cp < MAX_CP; cp++) {
	let got;
	if (cp < 0x10000) {
		got = bmp.minor[bmp.major[cp >> 6] + (cp & 63)];
	} else {
		const off = cp - 0x10000;
		const hi = 0xd800 + (off >> 10);
		const lo = 0xdc00 + (off & 0x3ff);
		const s1 = astral.s1[hi & 0x3ff];
		const s2 = astral.s2[(s1 << 5) + ((lo >> 5) & 31)];
		got = astral.s3[(s2 << 5) + (lo & 31)];
	}
	if (got !== compactProps[cp]) {
		throw new Error(
			`table round-trip mismatch at U+${cp.toString(16)}: got ${got}, expected ${compactProps[cp]}`,
		);
	}
}

const totalBytes =
	dfa.length +
	bmp.major.byteLength +
	bmp.minor.byteLength +
	astral.s1.length +
	astral.s2.length +
	astral.s3.length;

process.stderr.write(
	`dfa: ${numStates} states x ${dfaStride} stride (${dfa.length} B), safe limit=${SAFE_STATE_LIMIT}\n`,
);
process.stderr.write(
	`tables: bmp=${bmp.major.byteLength + bmp.minor.byteLength} B, astral=${astral.s1.length + astral.s2.length + astral.s3.length} B, total=${totalBytes} B\n`,
);

// #endregion

// #region output

const chooseType = (maxVal) => {
	if (maxVal <= 0xff) {
		return 'uint_least8_t';
	}
	if (maxVal <= 0xffff) {
		return 'uint_least16_t';
	}
	return 'uint_least32_t';
};

const formatArray = (name, data) => {
	let maxVal = 0;
	for (const value of data) {
		if (value > maxVal) {
			maxVal = value;
		}
	}
	const type = chooseType(maxVal);
	let out = `static const ${type} ${name}[${data.length}] = {\n\t`;

	for (let i = 0; i < data.length; i++) {
		out += String(data[i]);
		if (i + 1 < data.length) {
			out += (i + 1) % 16 === 0 ? ',\n\t' : ', ';
		}
	}

	return out + '\n};\n';
};

let output = `/* automatically generated by generate.js — do not edit */\n`;
output += `#include <stdint.h>\n\n`;
output += `#define DFA_SOT_STATE 0u\n`;
output += `#define DFA_OTHER_STATE ${DFA_OTHER_STATE}u\n`;
output += `#define DFA_SAFE_STATE_LIMIT ${SAFE_STATE_LIMIT}u\n`;
output += `#define PROP_SURROGATE ${PROP_SURROGATE}u\n\n`;

output += formatArray('grapheme_dfa', dfa);
output += '\n';
output += formatArray('bmp_major', bmp.major);
output += '\n';
output += formatArray('bmp_minor', bmp.minor);
output += '\n';
output += formatArray('astral_s1', astral.s1);
output += '\n';
output += formatArray('astral_s2', astral.s2);
output += '\n';
output += formatArray('astral_s3', astral.s3);

writeFileSync('grapheme-table.h', output);
process.stderr.write(`wrote grapheme-table.h\n`);

// #endregion
