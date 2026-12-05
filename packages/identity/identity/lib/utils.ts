import type { Handle } from '@atcute/lexicons';
import { isHandle } from '@atcute/lexicons/syntax';

import type * as t from './typedefs.ts';

export interface VerificationMaterial {
	type: string;
	publicKeyMultibase: string;
}

const isUrlParseSupported = 'parse' in URL;

export const isAtprotoServiceEndpoint = (input: string): boolean => {
	let url: URL | null = null;
	if (isUrlParseSupported) {
		url = URL.parse(input);
	} else {
		try {
			url = new URL(input);
		} catch {
			/* empty */
		}
	}

	return (
		url !== null &&
		(url.protocol === 'https:' || url.protocol === 'http:') &&
		url.pathname === '/' &&
		url.search === '' &&
		url.hash === ''
	);
};

const SIGNING_VERIFICATION_METHOD_TYPES: readonly string[] = [
	'Multikey',
	'EcdsaSecp256r1VerificationKey2019',
	'EcdsaSecp256k1VerificationKey2019',
];

const KEM_VERIFICATION_METHOD_TYPES: readonly string[] = ['Multikey', 'EcdsaSecp256r1VerificationKey2019'];

/**
 * extracts a valid verification method's key material from a DID document.
 *
 * @param doc DID document to search
 * @param predicate fragment identifier and optional allowed verification method types
 * @returns matching verification material, or `undefined` if not present or invalid
 */
export const getVerificationMaterial = (
	doc: t.DidDocument,
	predicate: { id: `#${string}`; types?: readonly string[] },
): VerificationMaterial | undefined => {
	const verificationMethods = doc.verificationMethod;
	if (!verificationMethods) {
		return;
	}

	const expectedId = `${doc.id}${predicate.id}`;
	const allowedTypes = predicate.types;

	for (let idx = 0, len = verificationMethods.length; idx < len; idx++) {
		const { id: methodId, type, controller, publicKeyMultibase } = verificationMethods[idx]!;

		if (methodId !== predicate.id && methodId !== expectedId) {
			continue;
		}

		if (controller !== doc.id || publicKeyMultibase === undefined) {
			continue;
		}

		if (allowedTypes !== undefined && !allowedTypes.includes(type)) {
			continue;
		}

		return { type, publicKeyMultibase };
	}
};

/**
 * extracts the `#atproto` signing key verification material from a DID document.
 *
 * @param doc DID document to search
 * @returns verification material for `#atproto`, or `undefined` if not present or invalid
 */
export const getAtprotoVerificationMaterial = (doc: t.DidDocument): VerificationMaterial | undefined => {
	return getVerificationMaterial(doc, {
		id: '#atproto',
		types: SIGNING_VERIFICATION_METHOD_TYPES,
	});
};

/**
 * extracts the `#atproto_label` labeler signing key verification material from a DID document.
 *
 * @param doc DID document to search
 * @returns verification material for `#atproto_label`, or `undefined` if not present or invalid
 */
export const getAtprotoLabelerVerificationMaterial = (
	doc: t.DidDocument,
): VerificationMaterial | undefined => {
	return getVerificationMaterial(doc, {
		id: '#atproto_label',
		types: SIGNING_VERIFICATION_METHOD_TYPES,
	});
};

/**
 * extracts the `#atproto_kem` key agreement verification material from a DID document.
 *
 * @param doc DID document to search
 * @returns verification material for `#atproto_kem`, or `undefined` if not present or invalid
 */
export const getAtprotoKemVerificationMaterial = (doc: t.DidDocument): VerificationMaterial | undefined => {
	return getVerificationMaterial(doc, {
		id: '#atproto_kem',
		types: KEM_VERIFICATION_METHOD_TYPES,
	});
};

export const getAtprotoHandle = (doc: t.DidDocument): Handle | null | undefined => {
	const alsoKnownAs = doc.alsoKnownAs;
	if (!alsoKnownAs) {
		return null;
	}

	const PREFIX = 'at://';

	for (let idx = 0, len = alsoKnownAs.length; idx < len; idx++) {
		const aka = alsoKnownAs[idx]!;

		if (!aka.startsWith(PREFIX)) {
			continue;
		}

		const raw = aka.slice(PREFIX.length);

		if (!isHandle(raw)) {
			return undefined;
		}

		return raw;
	}

	return null;
};

export const getAtprotoServiceEndpoint = (
	doc: t.DidDocument,
	predicate: { id: `#${string}`; type?: string },
): string | undefined => {
	const services = doc.service;
	if (!services) {
		return;
	}

	for (let idx = 0, len = services.length; idx < len; idx++) {
		const { id, type, serviceEndpoint } = services[idx]!;

		if (id !== predicate.id && id !== doc.id + predicate.id) {
			continue;
		}

		if (predicate.type !== undefined) {
			if (Array.isArray(type)) {
				if (!type.includes(predicate.type)) {
					continue;
				}
			} else {
				if (type !== predicate.type) {
					continue;
				}
			}
		}

		if (typeof serviceEndpoint !== 'string' || !isAtprotoServiceEndpoint(serviceEndpoint)) {
			continue;
		}

		return serviceEndpoint;
	}
};

export const getPdsEndpoint = (doc: t.DidDocument): string | undefined => {
	return getAtprotoServiceEndpoint(doc, {
		id: '#atproto_pds',
		type: 'AtprotoPersonalDataServer',
	});
};

export const getLabelerEndpoint = (doc: t.DidDocument): string | undefined => {
	return getAtprotoServiceEndpoint(doc, {
		id: '#atproto_labeler',
		type: 'AtprotoLabeler',
	});
};

export const getBlueskyChatEndpoint = (doc: t.DidDocument): string | undefined => {
	return getAtprotoServiceEndpoint(doc, {
		id: '#bsky_chat',
		type: 'BskyChatService',
	});
};

export const getBlueskyFeedgenEndpoint = (doc: t.DidDocument): string | undefined => {
	return getAtprotoServiceEndpoint(doc, {
		id: '#bsky_fg',
		type: 'BskyFeedGenerator',
	});
};

export const getBlueskyNotificationEndpoint = (doc: t.DidDocument): string | undefined => {
	return getAtprotoServiceEndpoint(doc, {
		id: '#bsky_notif',
		type: 'BskyNotificationService',
	});
};
