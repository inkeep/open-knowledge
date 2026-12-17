import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { isSandboxBlockedError } from '../../cloud-token-client.ts';
import { INSTALLED_DESKTOP_PRODUCT_NAMES } from '../../constants/product.ts';
import { cloudOriginSchema, type DesktopBuild } from '../../desktop-build.ts';
import { parseCloudServer } from '../../names/references.ts';
import type { GatewayDiscovery } from './discovery.ts';

export const GATEWAY_OWNER_PROOF_PATH = '/gateway-owner-proof';

const serviceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('device') }),
  z.strictObject({ kind: z.literal('configured'), server: cloudOriginSchema }),
]);
export const gatewayIdentitySchema = z.object({
  slot: z.enum(INSTALLED_DESKTOP_PRODUCT_NAMES),
  buildId: z.string().regex(/^[0-9a-f]{64}$/),
  service: serviceSchema,
  instance: z.string().min(1),
});
export type GatewayIdentity = Readonly<z.infer<typeof gatewayIdentitySchema>>;
export interface GatewayExpectation {
  readonly slot: 'oss';
  readonly buildId: string;
  readonly explicitOrigin?: string | null | undefined;
}
export function desktopGatewayExpectation(
  build: DesktopBuild,
  origin: string | null | undefined,
): GatewayExpectation | undefined {
  if (build.slot !== 'oss') return undefined;
  const value = origin?.trim();
  const explicitOrigin = origin === null ? null : value ? parseCloudServer(value) : undefined;
  if (value && !explicitOrigin) throw new Error('OK_CLOUD_ORIGIN must be an HTTP or HTTPS URL.');
  return {
    slot: build.slot,
    buildId: build.buildId,
    explicitOrigin,
  };
}

export function acceptsGatewayService(
  owner: GatewayIdentity,
  expected: GatewayExpectation,
): boolean {
  return (
    owner.slot === expected.slot &&
    (expected.explicitOrigin === undefined ||
      (owner.service.kind === 'device' ? null : owner.service.server) === expected.explicitOrigin)
  );
}
export function pinnedHostExpectation(
  expectation: GatewayExpectation | undefined,
  service: GatewayIdentity['service'] | undefined,
): GatewayExpectation | undefined {
  if (!expectation || expectation.explicitOrigin !== undefined || !service) return expectation;
  return { ...expectation, explicitOrigin: service.kind === 'configured' ? service.server : null };
}
export function gatewayBearer(token: string, owner: GatewayIdentity | undefined) {
  return owner?.slot === 'oss' ? token + '.' + owner.instance : token;
}
export const GATEWAY_CONFLICT =
  'The running OpenKnowledge-OSS process belongs to a different build or server, or could not be verified. Quit OpenKnowledge-OSS completely, including the menu bar or tray icon, then reopen with the intended OK_CLOUD_ORIGIN.';
export class GatewayConflictError extends Error {
  constructor(cause?: Error) {
    super(GATEWAY_CONFLICT, cause ? { cause } : undefined);
  }
}
const NONCE_PATTERN = /^[0-9a-f]{64}$/;

function gatewayOwnerProof(token: string, nonce: string, pid: number, port: number): string {
  return createHmac('sha256', token).update(`${nonce}\n${pid}\n${port}`).digest('hex');
}

export function answerGatewayOwnerProof(
  requestUrl: string,
  owner: Partial<GatewayIdentity> & {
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
    slot: owner.slot,
    buildId: owner.buildId,
    service: owner.service,
    instance: owner.instance,
    proof: gatewayOwnerProof(owner.token, nonce, owner.pid, owner.port),
  });
}

export type GatewayOwnerProof = 'owner' | 'older' | 'not-owner' | 'unanswered' | 'blocked';

export async function proveGatewayOwnerOverHttp(
  discovery: Pick<GatewayDiscovery, 'url' | 'pid' | 'port'>,
  token: string,
  options: {
    readonly protocol: number;
    readonly timeoutMs?: number | undefined;
    readonly expectation?: GatewayExpectation | undefined;
  },
): Promise<GatewayOwnerProof | GatewayIdentity> {
  const nonce = randomBytes(32).toString('hex');
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 1_000);
  let response: Response;
  try {
    response = await fetch(new URL(`${GATEWAY_OWNER_PROOF_PATH}?nonce=${nonce}`, discovery.url), {
      redirect: 'error',
      signal: deadline,
    });
  } catch (error) {
    return isSandboxBlockedError(error) ? 'blocked' : 'unanswered';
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
    if (typeof body.protocol !== 'number' || body.protocol < options.protocol) return 'older';
    if (!options.expectation) return 'owner';
    const identity = gatewayIdentitySchema.safeParse(body);
    if (
      !identity.success ||
      body.protocol !== options.protocol ||
      !acceptsGatewayService(identity.data, options.expectation) ||
      identity.data.buildId !== options.expectation.buildId
    )
      return 'not-owner';
    return identity.data;
  } catch {
    return deadline.aborted ? 'unanswered' : 'not-owner';
  }
}
