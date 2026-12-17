import type { Did } from '@atcute/lexicons';

/** thrown when OAuth login callback validation fails. */
export class LoginError extends Error {
	override name = 'LoginError';
}

/** thrown when the authorization server returns an OAuth error in the callback. */
export class AuthorizationError extends Error {
	override name = 'AuthorizationError';

	/** OAuth error code, e.g. `access_denied` */
	readonly error: string;
	/** server-provided `error_description`, if present */
	readonly description: string | undefined;

	/**
	 * @param error OAuth error code
	 * @param description server-provided error description
	 */
	constructor(error: string, description?: string) {
		super(description || error);
		this.error = error;
		this.description = description;
	}
}

/** thrown when OAuth metadata resolution fails. */
export class ResolverError extends Error {
	override name = 'ResolverError';
}

/** thrown when a session cannot be refreshed (e.g. deleted or revoked). */
export class TokenRefreshError extends Error {
	override name = 'TokenRefreshError';

	/** subject DID whose session failed to refresh */
	readonly sub: Did;

	/**
	 * @param sub subject DID
	 * @param message error message
	 * @param options optional error cause
	 */
	constructor(sub: Did, message: string, options?: ErrorOptions) {
		super(message, options);
		this.sub = sub;
	}
}

/** thrown when an authorization server endpoint returns a JSON OAuth error response. */
export class OAuthResponseError extends Error {
	override name = 'OAuthResponseError';

	/** raw HTTP response */
	readonly response: Response;
	/** parsed JSON response body */
	// oxlint-disable-next-line typescript/no-explicit-any
	readonly data: any;
	/** OAuth error code, if present in `data` */
	readonly error: string | undefined;
	/** OAuth error description, if present in `data` */
	readonly description: string | undefined;

	/**
	 * @param response raw HTTP response
	 * @param data parsed JSON body
	 */
	// oxlint-disable-next-line typescript/no-explicit-any
	constructor(response: Response, data: any) {
		const isObj = typeof data === 'object' && data !== null && !Array.isArray(data);
		const error = isObj && typeof data.error === 'string' ? data.error : undefined;
		const description =
			isObj && typeof data.error_description === 'string' ? data.error_description : undefined;

		const messageError = error ? `"${error}"` : 'unknown';
		const messageDesc = description ? `: ${description}` : '';

		super(`OAuth ${messageError} error${messageDesc}`);

		this.response = response;
		this.data = data;
		this.error = error;
		this.description = description;
	}

	/** HTTP status code of the response. */
	get status(): number {
		return this.response.status;
	}

	/** HTTP headers of the response. */
	get headers(): Headers {
		return this.response.headers;
	}
}

/** thrown when an authorization server endpoint returns an unexpected or malformed response. */
export class FetchResponseError extends Error {
	override name = 'FetchResponseError';

	/** raw HTTP response */
	readonly response: Response;

	/**
	 * @param response raw HTTP response
	 * @param message error description
	 */
	constructor(response: Response, message: string) {
		super(message);
		this.response = response;
	}

	/** HTTP status code of the response. */
	get status(): number {
		return this.response.status;
	}
}
