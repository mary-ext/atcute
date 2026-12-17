import type { ResolvedActor } from '@atcute/identity-resolver';
import type { ActorIdentifier } from '@atcute/lexicons';

import { clientId, redirectUri } from './config.ts';
import { generateDpopKey, generatePkce, randomBase64Url } from './crypto.ts';
import { AuthorizationError, LoginError } from './errors.ts';
import { resolveFromIdentifier, resolveFromService } from './resolvers.ts';
import { exchangeCode, pickServerMetadata, pushAuthorizationRequest } from './server.ts';
import { storeSession } from './sessions.ts';
import { deleteState, readState, writeState } from './store.ts';
import type { AuthorizationServerMetadata, OAuthPrompt, Session } from './types.ts';

export type AuthorizeTargetOptions =
	| { type: 'account'; identifier: ActorIdentifier }
	| { type: 'pds'; serviceUrl: string };

export interface AuthorizeOptions {
	target: AuthorizeTargetOptions;
	scope: string;
	state?: unknown;
	prompt?: OAuthPrompt | (string & {});
	display?: 'page' | 'popup' | 'touch' | 'wap';
	locale?: string;
}

/**
 * creates an authorization URL by pushing a PAR request and storing temporary login state.
 *
 * @param options authorization request options
 * @returns URL to redirect the user to for authorization
 */
export const createAuthorizationUrl = async (options: AuthorizeOptions): Promise<URL> => {
	const { target, scope, state = null, ...reqs } = options;

	let resolved: { identity?: ResolvedActor; metadata: AuthorizationServerMetadata };
	switch (target.type) {
		case 'account': {
			resolved = await resolveFromIdentifier(target.identifier);
			break;
		}
		case 'pds': {
			resolved = await resolveFromService(target.serviceUrl);
			break;
		}
	}

	const { identity, metadata } = resolved;

	let loginHint: string | undefined;
	if (identity !== undefined) {
		loginHint = identity.handle !== 'handle.invalid' ? identity.handle : identity.did;
	}

	const sid = randomBase64Url(18);
	const [pkce, dpopKey] = await Promise.all([generatePkce(), generateDpopKey()]);

	const params = {
		display: reqs.display,
		ui_locales: reqs.locale,
		prompt: reqs.prompt,

		redirect_uri: redirectUri,
		code_challenge: pkce.challenge,
		code_challenge_method: pkce.method,
		state: sid,
		login_hint: loginHint,
		response_mode: 'fragment',
		response_type: 'code',
		scope: scope,
	} satisfies Record<string, string | undefined>;

	writeState(sid, {
		dpopKey: dpopKey,
		metadata: pickServerMetadata(metadata),
		verifier: pkce.verifier,
		state: state,
		sub: identity?.did,
		aud: identity?.pds,
	});

	const response = await pushAuthorizationRequest(metadata, dpopKey, params);

	const authUrl = new URL(metadata.authorization_endpoint);
	authUrl.searchParams.set('client_id', clientId);
	authUrl.searchParams.set('request_uri', response.request_uri);

	return authUrl;
};

/**
 * finalizes an OAuth redirect callback by exchanging the authorization code for tokens and storing the
 * session.
 *
 * @param params callback query/fragment parameters
 * @returns created session and caller-provided state
 */
export const finalizeAuthorization = async (
	params: URLSearchParams,
): Promise<{ session: Session; state: unknown }> => {
	const issuer = params.get('iss');
	const sid = params.get('state');
	const code = params.get('code');
	const error = params.get('error');

	if (!sid || !(code || error)) {
		throw new LoginError(`missing parameters`);
	}

	const stored = readState(sid);
	if (stored === undefined) {
		throw new LoginError(`unknown state provided`);
	}
	deleteState(sid);

	if (error) {
		throw new AuthorizationError(error, params.get('error_description') ?? undefined);
	}

	const { dpopKey, metadata } = stored;
	const state = stored.state ?? null;

	if (issuer === null) {
		throw new LoginError(`missing issuer parameter`);
	}
	if (issuer !== metadata.issuer) {
		throw new LoginError(`issuer mismatch`);
	}

	const expected =
		stored.sub !== undefined && stored.aud !== undefined ? { sub: stored.sub, aud: stored.aud } : undefined;

	// `code` is guaranteed non-empty after checking `code || error` and rejecting `error` above
	const { info, token } = await exchangeCode(metadata, dpopKey, code!, stored.verifier, expected);

	const sub = info.sub;
	const session: Session = { dpopKey, info, token };

	storeSession(sub, session);

	return { session, state };
};
