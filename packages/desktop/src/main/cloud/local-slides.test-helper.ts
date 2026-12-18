import { randomUUID } from 'node:crypto';
import { type IncomingMessage, request } from 'node:http';
import { vi } from 'vitest';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import type { SlidevProcess } from '../slidev-server.ts';
import type { LocalSlidevStarter } from './local-deck.ts';
import { LocalCloudSlides, type SlideDeckBrain } from './local-slides.ts';
import { compilingDeckChecks } from './slidev-process.test-helper.ts';

export function localSlidesFixture({
  compilerPort = 12345,
  ...options
}: {
  workspaceRoot?: () => string;
  account?: (url: string) => string | null;
  deviceOrigin?: (brain: DeviceBrainIdentity) => string | null;
  deviceUnreachable?: (brain: DeviceBrainIdentity) => void;
  compilerPort?: number;
} = {}) {
  const spec: Extract<SlideDeckBrain, { readonly host: 'cloud' }> = {
    host: 'cloud',
    origin: 'https://cloud.example.test',
    projectUrl: 'https://cloud.example.test/projects/project',
    projectId: randomUUID(),
    projectName: 'Project',
    issuer: 'https://accounts.example.test',
  };
  const snapshot = {
    subject: 'alice',
    source: {
      projectId: spec.projectId,
      docId: randomUUID(),
      epoch: randomUUID(),
      seq: 0,
      name: 'deck',
      content: '---\nslides: true\ntheme: default\n---\n# Local\n',
      assets: [],
    },
  };
  let account: string | null = 'account-a';
  const start = vi.fn<LocalSlidevStarter>(async (entry) => {
    let alive = true;
    const listeners: ((code: number | null) => void)[] = [];
    const process: SlidevProcess = {
      ...compilingDeckChecks(() => entry),
      pid: undefined,
      isAlive: () => alive,
      onExit: (cb) => {
        listeners.push(cb);
      },
      signal: async () => {
        alive = false;
        for (const cb of listeners) cb(0);
      },
    };
    return { port: compilerPort, process };
  });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(snapshot));
  const service = new LocalCloudSlides({
    account: () => account,
    deviceOrigin: () => null,
    deviceUnreachable: () => undefined,
    start,
    endpoint: fetcher,
    ...options,
  });
  return {
    spec,
    snapshot,
    start,
    fetcher,
    service,
    revoke: () => {
      account = null;
    },
    rotate: () => {
      account = 'account-b';
    },
  };
}

export function gatewayResponse(url: URL) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port: url.port, headers: { host: url.host } },
      (res) => {
        res.resume();
        resolve(res);
      },
    );
    req.on('error', reject);
    req.end();
  });
}
