// pure-TypeScript BLAKE3 with arbitrary-length XOF output.
// reference: https://github.com/BLAKE3-team/BLAKE3-specs/blob/master/blake3.pdf

const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

const IV = new Uint32Array([
	0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_SCHEDULE = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	[2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8],
	[3, 4, 10, 12, 13, 2, 7, 14, 6, 5, 9, 0, 11, 15, 8, 1],
	[10, 7, 12, 9, 14, 3, 13, 15, 4, 0, 11, 2, 5, 8, 1, 6],
	[12, 13, 9, 11, 15, 10, 14, 8, 7, 2, 5, 3, 0, 1, 6, 4],
	[9, 14, 11, 5, 8, 12, 15, 1, 13, 3, 0, 10, 2, 6, 4, 7],
	[11, 15, 5, 0, 1, 9, 8, 6, 14, 10, 2, 12, 3, 4, 7, 13],
] as const;

const rotr = (x: number, n: number): number => {
	return (x >>> n) | (x << (32 - n));
};

const g = (state: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void => {
	let va = (state[a]! + state[b]! + mx) | 0;
	let vd = rotr(state[d]! ^ va, 16);
	let vc = (state[c]! + vd) | 0;
	let vb = rotr(state[b]! ^ vc, 12);

	va = (va + vb + my) | 0;
	vd = rotr(vd ^ va, 8);
	vc = (vc + vd) | 0;
	vb = rotr(vb ^ vc, 7);

	state[a] = va;
	state[b] = vb;
	state[c] = vc;
	state[d] = vd;
};

const compress = (
	cv: Uint32Array,
	blockWords: Uint32Array,
	counter: number,
	blockLen: number,
	flags: number,
	out: Uint32Array,
): void => {
	out[0] = cv[0]!;
	out[1] = cv[1]!;
	out[2] = cv[2]!;
	out[3] = cv[3]!;
	out[4] = cv[4]!;
	out[5] = cv[5]!;
	out[6] = cv[6]!;
	out[7] = cv[7]!;
	out[8] = IV[0]!;
	out[9] = IV[1]!;
	out[10] = IV[2]!;
	out[11] = IV[3]!;
	out[12] = counter >>> 0;
	out[13] = Math.floor(counter / 0x100000000) >>> 0;
	out[14] = blockLen >>> 0;
	out[15] = flags >>> 0;

	for (let r = 0; r < 7; r++) {
		const s = MSG_SCHEDULE[r]!;
		// column step
		g(out, 0, 4, 8, 12, blockWords[s[0]]!, blockWords[s[1]]!);
		g(out, 1, 5, 9, 13, blockWords[s[2]]!, blockWords[s[3]]!);
		g(out, 2, 6, 10, 14, blockWords[s[4]]!, blockWords[s[5]]!);
		g(out, 3, 7, 11, 15, blockWords[s[6]]!, blockWords[s[7]]!);
		// diagonal step
		g(out, 0, 5, 10, 15, blockWords[s[8]]!, blockWords[s[9]]!);
		g(out, 1, 6, 11, 12, blockWords[s[10]]!, blockWords[s[11]]!);
		g(out, 2, 7, 8, 13, blockWords[s[12]]!, blockWords[s[13]]!);
		g(out, 3, 4, 9, 14, blockWords[s[14]]!, blockWords[s[15]]!);
	}

	for (let i = 0; i < 8; i++) {
		out[i] = out[i]! ^ out[i + 8]!;
		out[i + 8] = out[i + 8]! ^ cv[i]!;
	}
};

const readBlockWords = (input: Uint8Array, offset: number, len: number, words: Uint32Array): void => {
	words.fill(0);
	for (let i = 0; i < len; i++) {
		words[i >>> 2] = words[i >>> 2]! | (input[offset + i]! << ((i & 3) << 3));
	}
};

interface OutputNode {
	inputCv: Uint32Array;
	blockWords: Uint32Array;
	counter: number;
	blockLen: number;
	flags: number;
}

const parentOutput = (leftCv: Uint32Array, rightCv: Uint32Array): OutputNode => {
	const blockWords = new Uint32Array(16);
	blockWords.set(leftCv, 0);
	blockWords.set(rightCv, 8);
	return {
		inputCv: IV,
		blockWords,
		counter: 0,
		blockLen: BLOCK_LEN,
		flags: PARENT,
	};
};

const chainingValue = (node: OutputNode): Uint32Array => {
	const out = new Uint32Array(16);
	compress(node.inputCv, node.blockWords, node.counter, node.blockLen, node.flags, out);
	return out.subarray(0, 8);
};

const compressChunk = (input: Uint8Array, offset: number, len: number, chunkCounter: number): OutputNode => {
	const cv = new Uint32Array(IV);
	const blockWords = new Uint32Array(16);
	const out = new Uint32Array(16);

	let pos = 0;
	let blocksCompressed = 0;

	while (len - pos > BLOCK_LEN) {
		readBlockWords(input, offset + pos, BLOCK_LEN, blockWords);
		const flags = blocksCompressed === 0 ? CHUNK_START : 0;
		compress(cv, blockWords, chunkCounter, BLOCK_LEN, flags, out);
		cv.set(out.subarray(0, 8));
		pos += BLOCK_LEN;
		blocksCompressed++;
	}

	const remaining = len - pos;
	readBlockWords(input, offset + pos, remaining, blockWords);
	const flags = (blocksCompressed === 0 ? CHUNK_START : 0) | CHUNK_END;

	return {
		inputCv: cv,
		blockWords,
		counter: chunkCounter,
		blockLen: remaining,
		flags,
	};
};

/**
 * computes a BLAKE3 extended output (XOF) of `outLen` bytes for `input`.
 *
 * @param input input bytes
 * @param outLen desired output length in bytes
 * @returns newly allocated `outLen`-byte digest
 */
export const blake3Xof = (input: Uint8Array, outLen: number): Uint8Array<ArrayBuffer> => {
	const cvStack: Uint32Array[] = [];
	let rootNode: OutputNode;

	if (input.length <= CHUNK_LEN) {
		rootNode = compressChunk(input, 0, input.length, 0);
	} else {
		let chunkCounter = 0;
		let offset = 0;

		while (input.length - offset > CHUNK_LEN) {
			const node = compressChunk(input, offset, CHUNK_LEN, chunkCounter);
			let newCv = chainingValue(node);
			chunkCounter++;
			offset += CHUNK_LEN;

			// merge completed subtrees while the number of trailing zero bits allows it
			let totalChunks = chunkCounter;
			while ((totalChunks & 1) === 0) {
				const leftCv = cvStack.pop()!;
				newCv = chainingValue(parentOutput(leftCv, newCv));
				totalChunks >>>= 1;
			}
			cvStack.push(newCv);
		}

		// final chunk
		let current = compressChunk(input, offset, input.length - offset, chunkCounter);
		while (cvStack.length > 0) {
			const leftCv = cvStack.pop()!;
			current = parentOutput(leftCv, chainingValue(current));
		}
		rootNode = current;
	}

	const output = new Uint8Array(outLen);
	const outWords = new Uint32Array(16);
	const rootFlags = rootNode.flags | ROOT;

	let outPos = 0;
	let outputBlockCounter = 0;

	while (outPos < outLen) {
		compress(
			rootNode.inputCv,
			rootNode.blockWords,
			outputBlockCounter,
			rootNode.blockLen,
			rootFlags,
			outWords,
		);
		outputBlockCounter++;

		const take = Math.min(BLOCK_LEN, outLen - outPos);
		for (let i = 0; i < take; i++) {
			output[outPos + i] = (outWords[i >>> 2]! >>> ((i & 3) << 3)) & 0xff;
		}
		outPos += take;
	}

	return output;
};
