import { telemetryUrlRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import type { CaptureResult } from 'posthog-js';

const FREE_TEXT_KEYS: ReadonlySet<string> = new Set([
  'title',
  '$el_text',
  'text',
  'href',
  'attr_id',
]);
const ELEMENT_CHAIN_FREE_TEXT = /(?:text|href|attr_id|attr__[\w-]+)="(?:\\.|[^"\\])*"/g;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function routedValue(value: unknown, origin: string): unknown {
  if (typeof value === 'string') return telemetryUrlRoute(value, origin) ?? value;
  if (Array.isArray(value)) return value.map((item) => routedValue(item, origin));
  if (isPlainRecord(value)) return routedRecord(value, origin);
  return value;
}

function routedRecord(record: Record<string, unknown>, origin: string): Record<string, unknown> {
  const routed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (FREE_TEXT_KEYS.has(key) || key.startsWith('attr__')) continue;
    const routedKey = telemetryUrlRoute(key, origin) ?? key;
    const next =
      key === '$elements_chain' && typeof value === 'string'
        ? value.replace(ELEMENT_CHAIN_FREE_TEXT, '')
        : routedValue(value, origin);
    const earlier = routed[routedKey];
    routed[routedKey] =
      Array.isArray(earlier) && Array.isArray(next) ? [...earlier, ...next] : next;
  }
  return routed;
}

export function withoutPagePaths(event: CaptureResult, origin: string): CaptureResult {
  return {
    ...event,
    properties: routedRecord(event.properties, origin),
    ...(event.$set && { $set: routedRecord(event.$set, origin) }),
    ...(event.$set_once && { $set_once: routedRecord(event.$set_once, origin) }),
  };
}
