/**
 * Longest an exiting MCP server waits for a sync in flight. Whoever stops the
 * daemon from outside must wait longer than this before forcing it.
 */
export const STOP_TIMEOUT_MS = 5_000;

/**
 * First line a client sends to ask the daemon to shut down. Windows has no
 * SIGTERM (`process.kill` ends the process at once), so `stop` asks over the pipe.
 */
export const STOP_REQUEST_LINE = '{"spannercg_stop":1}';
