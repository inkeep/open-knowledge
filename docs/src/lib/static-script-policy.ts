import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const manifestSchema = z.object({
  assets: z.array(z.string().regex(/^\/(?:vc-ap-[a-z0-9]+\/)?_next\/static\/$/)).min(1),
  routes: z
    .record(
      z.string().startsWith('/'),
      z
        .array(z.string().regex(/^'sha256-[A-Za-z0-9+/]{43}='$/))
        .min(1)
        .max(64),
    )
    .refine((routes) => Object.keys(routes).length > 0),
  mode: z.enum(['report-only', 'enforce']),
  deploymentHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
});

const publicHosts = [
  'openknowledge.ai',
  'openknowledge.com',
  'www.openknowledge.ai',
  'www.openknowledge.com',
  'ok-marketing.preview.inkeep.com',
  'ok-marketing-prod.preview.inkeep.com',
  'open-knowledge-docs.preview.inkeep.com',
  'open-knowledge-docs-prod.preview.inkeep.com',
];
const baseline =
  "base-uri 'none'; object-src 'none'; script-src-attr 'none'; frame-ancestors 'none'";

let manifest: z.infer<typeof manifestSchema> | null | undefined;
const reported = new Set<string>();

function reportOnce(message: string): void {
  if (process.env.VERCEL !== '1' || reported.has(message)) return;
  reported.add(message);
  console.error(`[product-docs-csp] ${message}`);
}

function readManifest() {
  if (manifest === undefined) {
    try {
      const file = join(process.cwd(), 'static-script-policy.generated.json');
      const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      manifest = parsed.success ? parsed.data : null;
    } catch {
      manifest = null;
    }
    if (!manifest) reportOnce('Static script policy manifest is missing, unreadable or invalid');
  }
  return manifest;
}

function assetOrigin(headers: Headers, deploymentHosts: readonly string[]): string | null {
  const host = headers.get('host');
  const forwarded = headers.get('x-forwarded-host');
  const deployed = [host, forwarded].find(
    (value) => value !== null && (publicHosts.includes(value) || deploymentHosts.includes(value)),
  );
  if (deployed) return `https://${deployed}`;
  if (process.env.VERCEL === '1') return null;
  const loopback = [forwarded, host].find(
    (value) => value !== null && /^(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]+$/.test(value),
  );
  return loopback ? `http://${loopback}` : null;
}

export function applyPublicHtmlPolicy(
  response: Headers,
  request: Headers,
  pathname: string,
  connect: string,
): void {
  const data = readManifest();
  const canonicalPath = pathname.replace(/\/$/, '') || '/';
  const hashes =
    data && Object.hasOwn(data.routes, canonicalPath) ? data.routes[canonicalPath] : null;
  const origin = data && hashes ? assetOrigin(request, data.deploymentHosts) : null;
  let scripts: string | undefined;
  if (data && hashes && origin) {
    const assets = data.assets.map((path) => `${origin}${path}`).join(' ');
    scripts = `script-src ${assets} ${hashes.join(' ')}; worker-src ${assets} blob:`;
  }
  const enforced = [baseline];
  const reporting: string[] = [];
  const connectMode = process.env.OK_PUBLIC_CONNECT_CSP_MODE || 'report-only';
  if (connectMode !== 'report-only' && connectMode !== 'enforce') {
    reportOnce('Invalid connection canary mode; retaining report-only');
  }
  const enforceConnections = connectMode === 'enforce';
  (enforceConnections ? enforced : reporting).push(connect);
  if (scripts) {
    (data?.mode === 'enforce' ? enforced : reporting).push(scripts);
  } else if (process.env.VERCEL === '1' && (!data || (hashes && !origin))) {
    if (hashes) reportOnce('An eligible HTML document has no approved deployment origin');
    if ((data?.mode ?? process.env.OK_PUBLIC_CSP_MODE) === 'enforce') {
      enforced.push("script-src 'none'; worker-src 'none'");
    }
  }
  response.append('Content-Security-Policy', enforced.join('; '));
  if (reporting.length > 0) {
    response.append('Content-Security-Policy-Report-Only', reporting.join('; '));
  }
}
