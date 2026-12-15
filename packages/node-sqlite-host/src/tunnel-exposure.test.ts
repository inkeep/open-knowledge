import { request as httpRequest } from 'node:http';
import { connect as createNetConnection } from 'node:net';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const EXTERNAL_HOST = 'myproject.ngrok.app';
const UNSERVED_API_PATH = '/api/not-served';

const rigs: FolderHostRig[] = [];

afterEach(async () => {
  await Promise.allSettled(rigs.splice(0).map((rig) => rig.close()));
});

async function bootRig(): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig({});
  rigs.push(rig);
  return rig;
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function raw(
  port: number,
  opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: { 'openknowledge-connection-type': 'local_mcp', ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function attemptCollabUpgrade(
  port: number,
  headers: Record<string, string>,
  path = '/collab',
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = createNetConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for /collab upgrade outcome'));
    }, 2000);
    const headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
    socket.on('connect', () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          ...headerLines,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });
    socket.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('101 Switching Protocols')) {
        clearTimeout(timer);
        socket.destroy();
        resolve('upgraded');
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve('closed');
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve('closed');
    });
  });
}

describe('the forwarding-header tripwire', () => {
  test('a proxied POST /brain-mcp is refused with the loopback-only hint', async () => {
    const rig = await bootRig();
    const res = await raw(rig.port, {
      method: 'POST',
      path: '/brain-mcp',
      headers: { host: `127.0.0.1:${rig.port}`, 'x-forwarded-for': '203.0.113.7' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('serves only this machine');
  });

  test('proxied requests are refused with the loopback-only hint', async () => {
    const rig = await bootRig();
    const res = await raw(rig.port, {
      path: UNSERVED_API_PATH,
      headers: { host: `127.0.0.1:${rig.port}`, 'x-forwarded-for': '203.0.113.7' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('serves only this machine');
  });

  test('vendor proxy headers (X-Real-IP, CF-Connecting-IP, True-Client-IP) also trip the wire', async () => {
    const rig = await bootRig();
    for (const header of ['x-real-ip', 'cf-connecting-ip', 'true-client-ip']) {
      const res = await raw(rig.port, {
        path: UNSERVED_API_PATH,
        headers: { host: `127.0.0.1:${rig.port}`, [header]: '203.0.113.7' },
      });
      expect(res.status, `${header} should trip the wire`).toBe(403);
      expect(res.body).toContain('serves only this machine');
    }
  });

  test('unproxied local requests are served as always', async () => {
    const rig = await bootRig();
    const api = await raw(rig.port, {
      path: UNSERVED_API_PATH,
      headers: { host: `127.0.0.1:${rig.port}` },
    });
    expect(api.status).toBe(404);
    const client = await connectFetchMcpClient(`${rig.url}/brain-mcp`, fetch);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('exec');
    } finally {
      await client.close();
    }
  });

  test('a proxied /collab upgrade is dropped', async () => {
    const rig = await bootRig();
    await expect(
      attemptCollabUpgrade(rig.port, {
        Host: `127.0.0.1:${rig.port}`,
        'X-Forwarded-For': '203.0.113.7',
      }),
    ).resolves.toBe('closed');
  });

  test('a tunnel Host is refused (no forwarding headers needed)', async () => {
    const rig = await bootRig();
    const res = await raw(rig.port, {
      method: 'POST',
      path: '/brain-mcp',
      headers: { host: EXTERNAL_HOST },
    });
    expect(res.status).toBe(403);
  });
});

describe('/brain-mcp refuses a foreign browser Origin', () => {
  test('a foreign browser Origin is refused on /brain-mcp', async () => {
    const rig = await bootRig();
    const res = await raw(rig.port, {
      method: 'POST',
      path: '/brain-mcp',
      headers: { host: `127.0.0.1:${rig.port}`, origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
  });
});
