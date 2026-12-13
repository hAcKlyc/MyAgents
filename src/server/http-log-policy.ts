const SILENT_HTTP_GET_LOG_PATHS = new Set([
  '/health',
  '/health/live',
  '/health/ready',
  '/health/functional',
  '/api/unified-log',
  '/api/session-state',
  '/agent/dir',
  '/sessions',
  '/api/commands',
  '/api/agents/enabled',
  '/api/git/branch',
]);

/** Successful poll/config reads have no per-request diagnostic value. */
export function shouldLogHttpRequest(method: string, pathname: string): boolean {
  // Do not log the frontend logger's own batch uploads.
  if (method === 'POST' && pathname === '/api/unified-log') return false;
  return method !== 'GET' || !SILENT_HTTP_GET_LOG_PATHS.has(pathname);
}
