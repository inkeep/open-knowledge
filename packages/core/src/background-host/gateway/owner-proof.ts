import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isSandboxBlockedError } from '../../cloud-token-client.ts';
import type { GatewayDiscovery } from './discovery.ts';

export const GATEWAY_OWNER_PROOF_PATH = '/gateway-owner-proof';

const NONCE_PATTERN = /^[0-9a-f]{64}$/;

function gatewayOwnerProof(token: string, nonce: string, pid: number, port: number): string {
  return createHmac('sha256', token).update(`${nonce}\n${pid}\n${port}`).digest('hex');
}

export function answerGatewayOwnerProof(
  requestUrl: string,
  owner: {
    readonly token: string;
    readonly pid: number;
    readonly port: number;
    readonly protocol: number;
  },
): string | null {
  const nonce = new URL(requestUrl, 'http://127.0.0.1').searchParams.get('nonce') ?? '';
  if (!NONCE_PATTERN.test(nonce)) return null;
  return JSON.stringify({
    pid: owner.pid,
    port: owner.port,
    protocol: owner.protocol,
    proof: gatewayOwnerProof(owner.token, nonce, owner.pid, owner.port),
  });
}

export type GatewayOwnerProof = 'owner' | 'older' | 'not-owner' | 'blocked';

export async function proveGatewayOwnerOverHttp(
  discovery: Pick<GatewayDiscovery, 'url' | 'pid' | 'port'>,
  token: string,
  options: { readonly protocol: number; readonly timeoutMs?: number },
): Promise<GatewayOwnerProof> {
  const nonce = randomBytes(32).toString('hex');
  let response: Response;
  try {
    response = await fetch(new URL(`${GATEWAY_OWNER_PROOF_PATH}?nonce=${nonce}`, discovery.url), {
      signal: AbortSignal.timeout(options.timeoutMs ?? 1_000),
    });
  } catch (error) {
    return isSandboxBlockedError(error) ? 'blocked' : 'not-owner';
  }
  try {
    if (!response.ok) return 'not-owner';
    const body = (await response.json()) as {
      pid?: unknown;
      port?: unknown;
      protocol?: unknown;
      proof?: unknown;
    };
    if (body.pid !== discovery.pid || body.port !== discovery.port) return 'not-owner';
    if (typeof body.proof !== 'string') return 'not-owner';
    const expected = Buffer.from(
      gatewayOwnerProof(token, nonce, discovery.pid, discovery.port),
      'hex',
    );
    const received = Buffer.from(body.proof, 'hex');
    if (received.length !== expected.length || !timingSafeEqual(received, expected))
      return 'not-owner';
    return typeof body.protocol === 'number' && body.protocol >= options.protocol
      ? 'owner'
      : 'older';
  } catch {
    return 'not-owner';
  }
}
