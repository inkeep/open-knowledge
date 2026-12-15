import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { parseProblem, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig();
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('/healthz', () => {
  test('answers 200 ok with no-store and nosniff', async () => {
    const res = await fetch(`${rig.url}/healthz`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('is exempt from the Host gate (orchestrator probes send IP hosts)', async () => {
    const refused = await rawRequest(rig.port, '/v1/brains/local/templates', {
      headers: { Host: '10.0.0.7:8080' },
    });
    expect(refused.status).toBe(403);

    const res = await rawRequest(rig.port, '/healthz', {
      headers: { Host: '10.0.0.7:8080' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe('ok');
  });

  test('is exempt from the forwarding-header tripwire (probes traverse proxies)', async () => {
    const refused = await rawRequest(rig.port, '/v1/brains/local/templates', {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    expect(refused.status).toBe(403);

    const res = await rawRequest(rig.port, '/healthz', {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    expect(res.status).toBe(200);
  });

  test('non-GET is refused with 405 and an Allow header', async () => {
    const res = await rawRequest(rig.port, '/healthz', { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET, HEAD');
    expect(parseProblem(res.body).type).toBe('urn:openknowledge:error:method-not-allowed');
  });

  test('query strings do not break the exact match', async () => {
    const res = await fetch(`${rig.url}/healthz?probe=1`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
  });
});
