import { configureOAuth } from '../config.ts';
import { getSession, getStoredSession, listStoredSessions, signOut, storeSession } from '../sessions.ts';

/** what another tab would be running: the client's own modules, in a document of their own */
const peer = { configureOAuth, getSession, getStoredSession, listStoredSessions, signOut, storeSession };

export type Peer = typeof peer;

Object.assign(globalThis, { peer });
