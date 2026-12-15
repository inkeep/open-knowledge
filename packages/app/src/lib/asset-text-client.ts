import { assetTextViewOf } from '@inkeep/openknowledge-core/asset-type';
import {
  ASSET_TEXT_MAX_BYTES,
  ProblemDetailsSchema,
  type ProblemType,
} from '@inkeep/openknowledge-core/schemas/api';
import { assetHref, versionedAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { type AssetLinkTarget, readAssetLink, shownCloudBrainOnDesktop } from '@/lib/asset-link';
import { localPageServer } from '@/lib/brain-scope';

export type AssetTextRefusal = 'too_large' | 'not_text' | 'link_expired' | 'out_of_scope';

export type AssetTextLoadResult =
  | { ok: true; text: string }
  | { ok: false; status?: number; refusal?: AssetTextRefusal };

export interface AssetTextLoadOptions {
  readonly version?: string;
}

export function isUnreadableAsText(refusal: AssetTextRefusal | undefined): boolean {
  return refusal === 'too_large' || refusal === 'not_text';
}

async function bytesWithin(response: Response, limit: number): Promise<Uint8Array | undefined> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    return undefined;
  }
  if (response.body === null) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const EXPIRED_LINK_ANSWERS: ReadonlySet<string> = new Set(['expired', 'lifetime-exceeded']);

const PATH_ESCAPE_PROBLEM = 'urn:openknowledge:error:path-escape' satisfies ProblemType;

type ForbiddenRefusal = Extract<AssetTextRefusal, 'link_expired' | 'out_of_scope'>;

export async function forbiddenRefusal(response: Response): Promise<ForbiddenRefusal | undefined> {
  if (response.status !== 403) {
    await response.body?.cancel();
    return undefined;
  }
  const answer = await response.text().catch(() => '');
  if (EXPIRED_LINK_ANSWERS.has(answer.trim())) return 'link_expired';
  return problemTypeOf(answer) === PATH_ESCAPE_PROBLEM ? 'out_of_scope' : undefined;
}

function problemTypeOf(answer: string): string | undefined {
  try {
    const problem = ProblemDetailsSchema.safeParse(JSON.parse(answer));
    return problem.success ? problem.data.type : undefined;
  } catch {
    return undefined;
  }
}

async function answeredExpiredLink(response: Response): Promise<boolean> {
  return (await forbiddenRefusal(response)) === 'link_expired';
}

const LINK_EXPIRED: AssetTextLoadResult = { ok: false, status: 403, refusal: 'link_expired' };
const OUT_OF_SCOPE: AssetTextLoadResult = { ok: false, status: 403, refusal: 'out_of_scope' };
const BRAIN_SERVER_UNAVAILABLE: AssetTextLoadResult = { ok: false };

async function loadLinkedText(
  target: AssetLinkTarget,
  signal: AbortSignal,
): Promise<AssetTextLoadResult> {
  const first = await globalThis.fetch((await readAssetLink(target, false)).link, { signal });
  if (first.ok || !(await answeredExpiredLink(first))) return textOf(first);
  const again = await globalThis.fetch((await readAssetLink(target, true)).link, { signal });
  if (!again.ok && (await answeredExpiredLink(again))) return LINK_EXPIRED;
  return textOf(again);
}

export async function loadAssetTextAt(
  href: string,
  signal: AbortSignal,
): Promise<AssetTextLoadResult> {
  let response = await globalThis.fetch(href, { signal });
  let refused = response.ok ? undefined : await forbiddenRefusal(response);
  if (refused === 'link_expired') {
    response = await globalThis.fetch(href, { signal, cache: 'no-store' });
    refused = response.ok ? undefined : await forbiddenRefusal(response);
    if (refused === 'link_expired') return LINK_EXPIRED;
  }
  if (refused === 'out_of_scope') return OUT_OF_SCOPE;
  return textOf(response);
}

async function textOf(response: Response): Promise<AssetTextLoadResult> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status: response.status };
  }
  const bytes = await bytesWithin(response, ASSET_TEXT_MAX_BYTES);
  if (bytes === undefined) return { ok: false, refusal: 'too_large' };
  const view = assetTextViewOf(bytes);
  return view.kind === 'text' ? { ok: true, text: view.text } : { ok: false, refusal: 'not_text' };
}

export function loadAssetText(
  path: string,
  signal: AbortSignal,
  options: AssetTextLoadOptions = {},
): Promise<AssetTextLoadResult> {
  const brain = shownCloudBrainOnDesktop();
  if (brain !== null)
    return loadLinkedText({ brain, path, listedVersion: options.version }, signal);
  if (window.okDesktop !== undefined && localPageServer() === undefined)
    return Promise.resolve(BRAIN_SERVER_UNAVAILABLE);
  return loadAssetTextAt(versionedAssetHref(assetHref(path), options.version), signal);
}
