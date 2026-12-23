/**
 * Longest an exiting MCP server waits for a sync in flight. Whoever stops the
 * daemon from outside must wait longer than this before forcing it.
 */
export const STOP_TIMEOUT_MS = 5_000;
