import { type Attributes, type Tracer, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { recordAssetLinkInserted } from './asset-link-telemetry';

const spans: { name: string; attributes: Attributes | undefined }[] = [];
let startSpanThrows = false;

beforeEach(() => {
  spans.length = 0;
  startSpanThrows = false;
  vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string, options?: { attributes?: Attributes }) => {
          if (startSpanThrows) throw new Error('otel provider fault');
          spans.push({ name, attributes: options?.attributes });
          return { end: () => undefined };
        },
      }) as unknown as Tracer,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('records which path a dropped file was linked by', () => {
  recordAssetLinkInserted('local');
  expect(spans).toEqual([
    {
      name: 'ok.cloud.asset_link.inserted',
      attributes: { 'ok.cloud.asset_link.target': 'local' },
    },
  ]);
});

test('a telemetry fault never reaches the upload', () => {
  startSpanThrows = true;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(() => recordAssetLinkInserted('reserved')).not.toThrow();
});
