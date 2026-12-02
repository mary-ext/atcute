/** HTTP header map accepted by verification helpers (Fetch `Headers` or Node-style record) */
export type HttpHeadersLike = Headers | Record<string, string | string[] | undefined>;

export const getHeader = (headers: HttpHeadersLike, name: string): string | string[] | null | undefined => {
	if (headers instanceof Headers) {
		return headers.get(name);
	}
	const lower = name.toLowerCase();
	const direct = headers[name] ?? headers[lower];
	if (direct !== undefined) {
		return direct;
	}
	for (const key in headers) {
		if (key.toLowerCase() === lower) {
			return headers[key];
		}
	}
	return undefined;
};
