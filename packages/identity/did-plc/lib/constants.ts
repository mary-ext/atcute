const SECOND = 1e3;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** how long an operation can be disputed by a higher-priority rotation key, in milliseconds */
export const DISPUTE_WINDOW = 72 * HOUR;
