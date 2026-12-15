import { describe, expect, test } from 'vitest';
import { type AssetServePlan, decideRangeRequest, planAssetServe } from './asset-serve-plan.ts';
import { serveAssetResponse } from './asset-serve-web.ts';
import type { AssetByteRange } from './storage/providers.ts';

const PATH = 'photo.png';
const PAYLOAD = Uint8Array.from({ length: 256 }, (_, i) => i);

function payloadSlice(range: AssetByteRange | undefined): ReadableStream<Uint8Array> {
  const bytes = range === undefined ? PAYLOAD : PAYLOAD.subarray(range.start, range.end + 1);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function plan(method: 'GET' | 'HEAD', range?: string, byteLength = PAYLOAD.byteLength) {
  return planAssetServe({
    method,
    requested: decideRangeRequest({ rangeHeader: range, ifRangeHeader: undefined, byteLength }),
    byteLength,
    path: PATH,
  });
}

function serve(p: AssetServePlan): Promise<Response> {
  return serveAssetResponse(p, async (range) => payloadSlice(range));
}

describe('the web writer streams the body the plan describes', () => {
  test('a full plan streams every byte under a 200', async () => {
    const response = await serve(plan('GET'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('256');
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PAYLOAD);
  });

  test('a partial plan streams exactly the planned slice under a 206', async () => {
    const response = await serve(plan('GET', 'bytes=10-19'));
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/256');
    expect(response.headers.get('content-length')).toBe('10');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      Uint8Array.from([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]),
    );
  });

  test('a suffix range streams the last bytes', async () => {
    const response = await serve(plan('GET', 'bytes=-3'));
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 253-255/256');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.from([253, 254, 255]));
  });

  test('HEAD carries the full headers and never opens the stream', async () => {
    let opened = 0;
    const response = await serveAssetResponse(plan('HEAD'), async (range) => {
      opened += 1;
      return payloadSlice(range);
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('256');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.body).toBeNull();
    expect(opened).toBe(0);
  });

  test('an unsatisfiable range answers 416 with Content-Range and never opens the stream', async () => {
    let opened = 0;
    const response = await serveAssetResponse(plan('GET', 'bytes=500-'), async (range) => {
      opened += 1;
      return payloadSlice(range);
    });
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */256');
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.body).toBeNull();
    expect(opened).toBe(0);
  });
});
