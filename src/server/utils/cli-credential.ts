import { createHmac, timingSafeEqual } from 'node:crypto';
import { INTERNAL_CLI_TOKEN_ENV, INTERNAL_CLI_TOKEN_HEADER } from '../../shared/externalCliCapabilities';

// Only the Sidecar owner needs the application-wide management credential.
// Child runtimes inherit a capability unique to the issuing process generation.
let host: string | undefined;
export function managementCredential(): string | undefined {
  return host ?? process.env[INTERNAL_CLI_TOKEN_ENV]?.trim();
}

function sign(key: string, scope: string) {
  return createHmac('sha256', key)
    .update('myagents:session-cli:' + scope)
    .digest('base64url');
}

export function bindSessionCredential() {
  const id = process.env.MYAGENTS_SIDECAR_ID;
  const generation = process.env.MYAGENTS_SIDECAR_GENERATION;
  const key = managementCredential();
  if (!id || !generation || !key || host) return;
  host = key;
  const scope = Buffer.from(JSON.stringify([id, generation])).toString('base64url');
  process.env[INTERNAL_CLI_TOKEN_ENV] = scope + '.' + sign(host, scope);
}

export function matchesCredential(request: Request, expected: string | undefined) {
  const supplied = request.headers.get(INTERNAL_CLI_TOKEN_HEADER)?.trim();
  if (!supplied || !expected) return false;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function isUnboundTerminal(request: Request) {
  const key = managementCredential();
  return Boolean(
    key &&
      process.env.MYAGENTS_SIDECAR_ROLE === 'global' &&
      matchesCredential(request, 'terminal.' + sign(key, 'terminal')),
  );
}

// Agent removal intentionally targets Global even when invoked inside a Session.
export function isRemovalCredential(request: Request) {
  const key = managementCredential();
  const scope = request.headers.get(INTERNAL_CLI_TOKEN_HEADER)?.split('.')[0];
  return Boolean(key && scope && matchesCredential(request, scope + '.' + sign(key, scope)));
}
