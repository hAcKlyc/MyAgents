import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getSidecarPort } from '../utils/sidecar-port';

export interface BrowserCapabilityProjection {
  url: string;
  token: string;
  hostGeneration: number;
}

export interface VerifiedBrowserCapability {
  productSessionId: string;
  workspacePath: string;
  hostGeneration: number;
}

let generation = 0;
let current: BrowserCapabilityProjection | undefined;
let productId: string | undefined;
const observers = new Set<(generation: number, disabled: boolean) => void>();

export function onBrowserRetired(
  listener: (generation: number, disabled: boolean) => void,
): () => void {
  observers.add(listener);
  return () => observers.delete(listener);
}

// Only the owning runtime can retire its projection. Late close notifications
// must not invalidate a replacement Query with the same selection.
export function retireBrowserRuntime(
  expected?: Pick<BrowserCapabilityProjection, 'hostGeneration' | 'token'>,
  disabled = false,
): void {
  if (
    expected &&
    (current?.hostGeneration !== expected.hostGeneration ||
      current.token !== expected.token)
  )
    return;
  const old = current;
  current = undefined;
  if (disabled) productId = undefined;
  if (old || disabled)
    for (const notify of observers)
      notify(old?.hostGeneration ?? generation, disabled);
}

function sourceId(): string {
  const id = process.env.MYAGENTS_SIDECAR_ID?.trim();
  if (!id || id === '__global__' || !getSidecarPort())
    throw new Error('Browser requires a bound Session Sidecar');
  return id;
}

// This credential authenticates discovery on the existing Session port only.
// Rust validates the actual product identity, owner and root on first use.
export async function acquireBrowserCapability(
  signal?: AbortSignal,
): Promise<BrowserCapabilityProjection> {
  signal?.throwIfAborted();
  productId ??= sourceId();
  current ??= Object.freeze({
    url: `http://127.0.0.1:${getSidecarPort()}/mcp/playwright`,
    token: randomBytes(16).toString('hex'),
    hostGeneration: ++generation,
  });
  return current;
}

export async function adoptBrowserProductSession(
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  sourceId();
  if (!id.trim() || id === '__global__')
    throw new Error('Invalid browser Session');
  if (productId && productId !== id && !productId.startsWith('pending-'))
    retireBrowserRuntime(undefined, true);
  productId = id;
}

export async function verifyBrowserCapability(
  token: string,
  signal?: AbortSignal,
): Promise<VerifiedBrowserCapability> {
  signal?.throwIfAborted();
  if (
    !current ||
    !productId ||
    !/^[a-f0-9]{32}$/.test(token) ||
    !timingSafeEqual(Buffer.from(current.token), Buffer.from(token))
  ) {
    throw new Error('Invalid browser credential');
  }
  return {
    productSessionId: productId,
    hostGeneration: current.hostGeneration,
    workspacePath: '',
  };
}
