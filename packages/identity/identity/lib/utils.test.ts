import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { type DidDocument, type Service, didDocument } from './typedefs.ts';
import {
	getAtprotoHandle,
	getAtprotoKemVerificationMaterial,
	getAtprotoLabelerVerificationMaterial,
	getAtprotoServiceEndpoint,
	getAtprotoVerificationMaterial,
	getBlueskyChatEndpoint,
	getBlueskyFeedgenEndpoint,
	getBlueskyNotificationEndpoint,
	getLabelerEndpoint,
	getPdsEndpoint,
	getVerificationMaterial,
} from './utils.ts';

const PRONOUNS_LABELER_DID_DOC = v.parse(didDocument, {
	'@context': [
		'https://www.w3.org/ns/did/v1',
		'https://w3id.org/security/multikey/v1',
		'https://w3id.org/security/suites/secp256k1-2019/v1',
	],
	id: 'did:plc:wkoofae5uytcm7bjncmev6n6',
	alsoKnownAs: ['at://pronouns.diy'],
	verificationMethod: [
		{
			id: 'did:plc:wkoofae5uytcm7bjncmev6n6#atproto',
			type: 'Multikey',
			controller: 'did:plc:wkoofae5uytcm7bjncmev6n6',
			publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
		},
		{
			id: 'did:plc:wkoofae5uytcm7bjncmev6n6#atproto_label',
			type: 'Multikey',
			controller: 'did:plc:wkoofae5uytcm7bjncmev6n6',
			publicKeyMultibase: 'zQ3shQo2ZK9ZwNRxkEM1sSkpJKfx1NN6WWcvtMTDyJeCwPB7o',
		},
	],
});

describe('getAtprotoServiceEndpoint', () => {
	const DID = 'did:web:example.com';
	const createDoc = (...service: Service[]): DidDocument => ({ id: DID, service });

	it.each([
		['getPdsEndpoint', getPdsEndpoint, '#atproto_pds', 'AtprotoPersonalDataServer'],
		['getLabelerEndpoint', getLabelerEndpoint, '#atproto_labeler', 'AtprotoLabeler'],
		['getBlueskyChatEndpoint', getBlueskyChatEndpoint, '#bsky_chat', 'BskyChatService'],
		['getBlueskyFeedgenEndpoint', getBlueskyFeedgenEndpoint, '#bsky_fg', 'BskyFeedGenerator'],
		[
			'getBlueskyNotificationEndpoint',
			getBlueskyNotificationEndpoint,
			'#bsky_notif',
			'BskyNotificationService',
		],
	])('%s matches both the id and type', (_name, getEndpoint, id, type) => {
		const serviceEndpoint = 'https://service.example';

		expect(getEndpoint(createDoc({ id, type, serviceEndpoint }))).toBe(serviceEndpoint);
		expect(getEndpoint(createDoc({ id: `${DID}${id}`, type, serviceEndpoint }))).toBe(serviceEndpoint);
		expect(getEndpoint(createDoc({ id, type: ['Other', type], serviceEndpoint }))).toBe(serviceEndpoint);

		expect(getEndpoint(createDoc({ id, type: 'Other', serviceEndpoint }))).toBeUndefined();
		expect(getEndpoint(createDoc({ id, type: ['Other'], serviceEndpoint }))).toBeUndefined();
		expect(getEndpoint(createDoc({ id: '#other', type, serviceEndpoint }))).toBeUndefined();
		expect(getEndpoint({ id: DID })).toBeUndefined();
	});

	it.each<[Service['serviceEndpoint'], boolean]>([
		['http://localhost:2583', true],
		['https://pds.example/', true],
		['https://pds.example/path', false],
		['https://pds.example/?query', false],
		['https://pds.example/#hash', false],
		['ftp://pds.example', false],
		[['https://pds.example'], false],
		[{ main: 'https://pds.example' }, false],
	])('takes %j as an endpoint: %s', (serviceEndpoint, accepted) => {
		const doc = createDoc({ id: '#a', type: 'A', serviceEndpoint });

		expect(getAtprotoServiceEndpoint(doc, { id: '#a' })).toBe(accepted ? serviceEndpoint : undefined);
	});
});

describe('getAtprotoHandle', () => {
	it.each([
		['no aliases', undefined, null],
		['no at:// aliases', ['https://example.com'], null],
		[
			'a handle after other aliases',
			['https://example.com', 'at://a.example', 'at://b.example'],
			'a.example',
		],
		// the first at:// alias is the only one considered
		['an invalid handle first', ['at://invalid', 'at://b.example'], undefined],
	])('handles documents with %s', (_name, alsoKnownAs, expected) => {
		expect(getAtprotoHandle({ id: 'did:web:example.com', alsoKnownAs })).toBe(expected);
	});
});

describe('getVerificationMaterial', () => {
	it('grabs PDS signing keys', () => {
		expect(getAtprotoVerificationMaterial(PRONOUNS_LABELER_DID_DOC)).toEqual({
			type: 'Multikey',
			publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
		});
	});

	it('grabs labeler signing keys', () => {
		expect(getAtprotoLabelerVerificationMaterial(PRONOUNS_LABELER_DID_DOC)).toEqual({
			type: 'Multikey',
			publicKeyMultibase: 'zQ3shQo2ZK9ZwNRxkEM1sSkpJKfx1NN6WWcvtMTDyJeCwPB7o',
		});
	});

	it('grabs signing keys from relative fragment ids', () => {
		const doc = v.parse(didDocument, {
			id: 'did:web:example.com',
			verificationMethod: [
				{
					id: '#atproto',
					type: 'Multikey',
					controller: 'did:web:example.com',
					publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
				},
			],
		});

		expect(getAtprotoVerificationMaterial(doc)).toEqual({
			type: 'Multikey',
			publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
		});
	});

	it('grabs KEM keys from absolute and relative fragment ids', () => {
		const absoluteDoc = v.parse(didDocument, {
			id: 'did:plc:wkoofae5uytcm7bjncmev6n6',
			verificationMethod: [
				{
					id: 'did:plc:wkoofae5uytcm7bjncmev6n6#atproto_kem',
					type: 'Multikey',
					controller: 'did:plc:wkoofae5uytcm7bjncmev6n6',
					publicKeyMultibase: 'zDnaerx9CtbPJ1q36T5Ln5wYt3MQYeGRG5ehnPAmxcf5mDZpv',
				},
			],
		});

		expect(getAtprotoKemVerificationMaterial(absoluteDoc)).toEqual({
			type: 'Multikey',
			publicKeyMultibase: 'zDnaerx9CtbPJ1q36T5Ln5wYt3MQYeGRG5ehnPAmxcf5mDZpv',
		});

		const relativeDoc = v.parse(didDocument, {
			id: 'did:web:example.com',
			verificationMethod: [
				{
					id: '#atproto_kem',
					type: 'EcdsaSecp256r1VerificationKey2019',
					controller: 'did:web:example.com',
					publicKeyMultibase: 'z2uZ3zP9Z4q8eL8N5xL6M1Q4wW2R7sT9uV3yX5aB7cD9eF',
				},
			],
		});

		expect(getAtprotoKemVerificationMaterial(relativeDoc)).toEqual({
			type: 'EcdsaSecp256r1VerificationKey2019',
			publicKeyMultibase: 'z2uZ3zP9Z4q8eL8N5xL6M1Q4wW2R7sT9uV3yX5aB7cD9eF',
		});

		expect(getAtprotoKemVerificationMaterial(PRONOUNS_LABELER_DID_DOC)).toBeUndefined();
	});

	it('rejects unsupported types and mismatched controllers', () => {
		const wrongSigningTypeDoc = v.parse(didDocument, {
			id: 'did:web:example.com',
			verificationMethod: [
				{
					id: 'did:web:example.com#atproto',
					type: 'JsonWebKey2020',
					controller: 'did:web:example.com',
					publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
				},
			],
		});

		expect(getAtprotoVerificationMaterial(wrongSigningTypeDoc)).toBeUndefined();
		expect(
			getVerificationMaterial(wrongSigningTypeDoc, { id: '#atproto', types: ['JsonWebKey2020'] }),
		).toEqual({
			type: 'JsonWebKey2020',
			publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
		});

		const wrongKemTypeDoc = v.parse(didDocument, {
			id: 'did:web:example.com',
			verificationMethod: [
				{
					id: 'did:web:example.com#atproto_kem',
					type: 'EcdsaSecp256k1VerificationKey2019',
					controller: 'did:web:example.com',
					publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
				},
			],
		});

		expect(getAtprotoKemVerificationMaterial(wrongKemTypeDoc)).toBeUndefined();

		const wrongControllerDoc = v.parse(didDocument, {
			id: 'did:web:example.com',
			verificationMethod: [
				{
					id: 'did:web:example.com#atproto',
					type: 'Multikey',
					controller: 'did:web:other.example.com',
					publicKeyMultibase: 'zQ3sho8kubdqeS5wbxPDpNBBqg2tvJTKF1jovJKzQzhu4S8fH',
				},
				{
					id: 'did:web:example.com#atproto_kem',
					type: 'Multikey',
					controller: 'did:web:other.example.com',
					publicKeyMultibase: 'zDnaerx9CtbPJ1q36T5Ln5wYt3MQYeGRG5ehnPAmxcf5mDZpv',
				},
			],
		});

		expect(getAtprotoVerificationMaterial(wrongControllerDoc)).toBeUndefined();
		expect(getAtprotoKemVerificationMaterial(wrongControllerDoc)).toBeUndefined();
	});
});
