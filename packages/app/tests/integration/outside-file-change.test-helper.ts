import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { parseAuthRejectionWire } from '@inkeep/openknowledge-server';
import { expect } from 'vitest';
import * as Y from 'yjs';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestClient,
  createTestServer,
  deletePageRequest,
  fetchDocumentContent,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from './test-harness';

export const POLL_MS = 45_000;

export interface WatchedClient extends TestClient {
  readonly closes: () => number;
}

export interface Rejection {
  readonly kind: string | null;
  readonly payload: string | undefined;
}

export interface RawPeer {
  readonly doc: Y.Doc;
  readonly text: () => string;
  readonly synced: () => boolean;
  readonly rejections: Rejection[];
  readonly destroy: () => void;
}

export interface Brain {
  readonly server: TestServer;
  readonly contentDir: string;
  path(docName: string): string;
  disk(docName: string): string | null;
  listed(docName: string): Promise<boolean>;
  open(docName: string): Promise<WatchedClient>;
  connectRaw(docName: string): RawPeer;
  readContent(docName: string): Promise<{ status: number; content: string | null }>;
  append(docName: string, markdown: string): Promise<void>;
  deleteInApp(docName: string): Promise<void>;
  recreate(docName: string, deadlineMs?: number): Promise<void>;
  fence(): Promise<void>;
}

export async function startBrain(
  files: Record<string, string>,
  registerCleanup: (cleanup: () => Promise<void> | void) => void,
): Promise<Brain> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-outside-change-')));
  const clients: WatchedClient[] = [];
  const peers: RawPeer[] = [];
  let server: TestServer | undefined;
  registerCleanup(() =>
    runTeardownPhases(
      ...peers.map((peer) => () => peer.destroy()),
      ...clients.map((client) => () => client.cleanup()),
      async () => {
        await server?.cleanup();
      },
      () => rmSync(contentDir, { recursive: true, force: true }),
    ),
  );
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(contentDir, name), content);
  server = await createTestServer({ contentDir });
  const running = server;
  const path = (docName: string) => join(contentDir, `${docName}.md`);
  let fences = 0;

  return {
    server: running,
    contentDir,
    path,
    disk: (docName) => (existsSync(path(docName)) ? readFileSync(path(docName), 'utf-8') : null),
    listed: async (docName) => (await readListedDocumentNames(running.baseUrl)).includes(docName),
    async open(docName) {
      const client = await createTestClient(running.port, docName, { resetOnCleanup: false });
      let closes = 0;
      client.provider.on('close', () => {
        closes += 1;
      });
      const watched: WatchedClient = Object.assign(client, { closes: () => closes });
      clients.push(watched);
      return watched;
    },
    connectRaw(docName) {
      const doc = new Y.Doc();
      const rejections: Rejection[] = [];
      let synced = false;
      const provider = new HocuspocusProvider({
        token: JSON.stringify({ clientConnectionType: 'browser' }),
        url: `${running.wsUrl}/collab`,
        name: docName,
        document: doc,
        onSynced: () => {
          synced = true;
        },
        onAuthenticationFailed: ({ reason }) => {
          rejections.push(parseAuthRejectionWire(reason));
        },
      });
      provider.on('close', () => {
        void provider.sendToken();
      });
      const peer: RawPeer = {
        doc,
        text: () => doc.getText('source').toString(),
        synced: () => synced,
        rejections,
        destroy: () => {
          provider.destroy();
          doc.destroy();
        },
      };
      peers.push(peer);
      return peer;
    },
    async readContent(docName) {
      const response = await fetchDocumentContent(running.baseUrl, `${docName}.md`);
      if (response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status, content: null };
      }
      const body = (await response.json()) as { content: string };
      return { status: 200, content: body.content };
    },
    async append(docName, markdown) {
      const response = await agentWriteMdRequest(running, {
        docName,
        markdown,
        position: 'append',
        agentId: 'outside-change-writer',
      });
      expect(response.status, await response.clone().text()).toBe(200);
    },
    async deleteInApp(docName) {
      const response = await deletePageRequest(running, docName);
      expect(response.status, await response.clone().text()).toBe(200);
    },
    async recreate(docName, deadlineMs = POLL_MS) {
      const deadline = Date.now() + deadlineMs;
      for (;;) {
        const response = await createPageRequest(running, { path: `${docName}.md` });
        const body = await response.text();
        if (response.ok) return;
        const notYetTakenIn =
          response.status === 409 &&
          (body.includes('DOC_ALREADY_EXISTS') || body.includes('doc-already-exists'));
        expect(notYetTakenIn, `creating ${docName} answered ${response.status} ${body}`).toBe(true);
        if (Date.now() > deadline)
          throw new Error(
            `creating ${docName} was still refused as already existing after ${deadlineMs}ms on the store-backed host`,
          );
        await wait(25);
      }
    },
    async fence() {
      fences += 1;
      const name = `fence-${fences}-${crypto.randomUUID()}`;
      writeFileSync(path(name), `# Fence ${fences}\n`);
      await pollUntil(
        async () => (await readListedDocumentNames(running.baseUrl)).includes(name),
        POLL_MS,
        50,
        `the fence file ${name} to be listed`,
      );
    },
  };
}
