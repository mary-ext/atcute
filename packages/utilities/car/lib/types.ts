import { type Cid, type CidLink, CidLinkWrapper } from '@atcute/cid';

export interface CarV1Header {
	version: 1;
	roots: CidLink[];
}

export const isCarV1Header = (value: unknown): value is CarV1Header => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const { version, roots }: Partial<Record<keyof CarV1Header, unknown>> = value;
	return version === 1 && Array.isArray(roots) && roots.every((root) => root instanceof CidLinkWrapper);
};

export interface CarHeader {
	headerStart: number;
	headerEnd: number;

	data: CarV1Header;
	dataStart: number;
	dataEnd: number;
}

export interface CarEntry {
	entryStart: number;
	entryEnd: number;

	cid: Cid;
	cidStart: number;
	cidEnd: number;

	bytes: Uint8Array;
	bytesStart: number;
	bytesEnd: number;
}

/** options for reading a CAR archive */
export interface CarReaderOptions {
	/**
	 * verifies each block against its CID; disable for trusted or separately verified archives
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/** maximum total byte length allowed for the CAR archive */
	maxBytes?: number;
	/** maximum number of blocks allowed in the CAR archive */
	maxBlocks?: number;
}

/** represents a block to be written to a CAR file */
export interface CarBlock {
	/** the CID of the block (as bytes) */
	cid: Uint8Array;
	/** the block data */
	data: Uint8Array;
}
