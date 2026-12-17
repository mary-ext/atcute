export const extractContentType = (headers: Headers): string | undefined => {
	return headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
};

export const hasWwwAuthError = (response: Response, schemes: readonly string[], error: string): boolean => {
	if (response.status !== 401) {
		return false;
	}

	const header = response.headers.get('www-authenticate');
	if (header === null) {
		return false;
	}

	for (let idx = 0, len = schemes.length; idx < len; idx++) {
		if (header.startsWith(schemes[idx]!)) {
			return header.includes(`error="${error}"`);
		}
	}

	return false;
};
