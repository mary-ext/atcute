import type { TestServer } from './server.ts';

/**
 * answers each connection with the frames scripted for it, hanging up on all but the last
 *
 * @param server test server
 * @param script frames to send on each connection
 * @returns `cursor` parameter of each connection
 */
export const play = async (
	server: TestServer,
	script: (string | Uint8Array)[][],
): Promise<(string | null)[]> => {
	const cursors: (string | null)[] = [];

	for (const [index, frames] of script.entries()) {
		const { socket, url } = await server.accept();
		cursors.push(url.searchParams.get('cursor'));

		for (const data of frames) {
			socket.send(data);
		}

		if (index < script.length - 1) {
			socket.close();
		}
	}

	return cursors;
};
