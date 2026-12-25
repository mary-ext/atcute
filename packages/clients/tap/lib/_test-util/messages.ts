import { literal, object, record, string, tidString } from '@atcute/lexicons/validations';

/** schema for `com.example.post` */
export const post = record(tidString(), object({ $type: literal('com.example.post'), text: string() }));

/**
 * creates an identity message
 *
 * @param id event ID
 * @param overrides identity fields to replace
 * @returns message as sent by Tap
 */
export const identityMessage = (id: number, overrides?: Record<string, unknown>) => {
	return {
		id,
		type: 'identity',
		identity: {
			did: 'did:web:alice.test',
			handle: 'alice.test',
			is_active: true,
			status: 'active',
			...overrides,
		},
	};
};
