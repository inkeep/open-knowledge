import { INTAKE_BASE_URL } from '@inkeep/openknowledge-core/constants/product';

const SUBSCRIBE_ENDPOINT = new URL('/api/subscribe', INTAKE_BASE_URL).href;

export type SubscribeSource = 'resources_menu' | 'post_update_card' | 'onboarding';

export type SubscribeResult =
  | { ok: true }
  | { ok: false; reason: 'invalid' | 'unavailable' | 'error' };

export async function submitSubscribe(
  email: string,
  source: SubscribeSource,
): Promise<SubscribeResult> {
  try {
    const response = await fetch(SUBSCRIBE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, source }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      return { ok: true };
    }
    if (response.status === 400) {
      return { ok: false, reason: 'invalid' };
    }
    if (response.status === 503) {
      return { ok: false, reason: 'unavailable' };
    }
    console.warn(`[subscribe] action=submit result=http-error status=${response.status}`);
    return { ok: false, reason: 'error' };
  } catch (err) {
    console.warn(
      `[subscribe] action=submit result=network-error message=${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { ok: false, reason: 'error' };
  }
}
