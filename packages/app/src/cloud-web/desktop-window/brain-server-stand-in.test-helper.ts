import { publicApiRouteNotFound } from '@inkeep/openknowledge-server/public-api-handler';
import { onTestFinished } from 'vitest';
import { getShownBrain } from '@/lib/brain-scope';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  documentItem,
  filesListedAt,
  withAncestorFolders,
} from '@/test-utils/file-items.test-helper';
import { DESKTOP_CLOUD_SERVER } from './desktop-window.test-helper';

export const BRAIN_SERVER = 'http://127.0.0.1:45123';

export interface BrainServerStandInOptions {
  readonly agentThreads?: boolean;
  readonly documents?: readonly string[];
  readonly trashRetentionDays?: number;
  readonly answer?: (url: URL) => Response | undefined;
  readonly WebSocket?: typeof WebSocket;
  readonly ThreadWebSocket?: typeof WebSocket;
}

function brainServerAnswer(url: URL, options: BrainServerStandInOptions): Response {
  const answer = options.answer?.(url);
  if (answer !== undefined) return answer;
  const shown = getShownBrain();
  const brainApi = shown?.kind === 'local' ? `/v1/brains/${shown.brain.brainId}` : null;
  switch (url.pathname) {
    case '/api/server-info':
      return Response.json({ serverInstanceId: 'brain-1' });
    case `${brainApi}/server`:
      return Response.json({
        serverInstanceId: 'brain-1',
        runtimeVersion: '0.0.0-unknown',
        protocolVersion: 1,
        serves: {
          history: true,
          comments: true,
          search: true,
          uploads: true,
          trash: true,
          deleteUndo: true,
          linkGraph: true,
          agentThreads: options.agentThreads ?? false,
          skillMoves: false,
        },
        uploadLimits: null,
        trashRetentionDays: options.trashRetentionDays ?? null,
        collaborationKeepAlive: 'ping',
        editorOpenByteLimit: null,
      });
    case `${brainApi}/files`:
      return Response.json(
        filesListedAt(
          withAncestorFolders(
            (options.documents ?? ['note']).map((docName) =>
              documentItem(`${docName}.md`, {
                title: docName,
                size: 1,
                updatedAt: '2026-11-01T00:00:00.000Z',
              }),
            ),
          ),
          url,
        ),
      );
    default:
      return publicApiRouteNotFound();
  }
}

const socketsOpened: string[] = [];

export function serveBrainToThePage(options: BrainServerStandInOptions = {}): void {
  const pageFetch = window.fetch;
  const PageSocket = window.WebSocket;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input), location.href);
    return target.origin === BRAIN_SERVER
      ? Promise.resolve(brainServerAnswer(target, options))
      : pageFetch(input, init);
  }) as typeof fetch;
  window.WebSocket = new Proxy(PageSocket, {
    construct(Socket, args) {
      const [url, protocols] = args as ConstructorParameters<typeof WebSocket>;
      if (options.ThreadWebSocket !== undefined && new URL(url).pathname === '/collab/thread')
        return new options.ThreadWebSocket(url, protocols);
      if (
        options.WebSocket !== undefined &&
        String(url).startsWith(BRAIN_SERVER.replace('http', 'ws'))
      )
        return new options.WebSocket(url, protocols);
      socketsOpened.push(String(url));
      return new Socket(url, protocols);
    },
  });
  onTestFinished(() => {
    window.fetch = pageFetch;
    window.WebSocket = PageSocket;
    socketsOpened.length = 0;
  });
}

export function signedOutThisComputer(
  endpoint: LocalEndpointStandIn,
  options: BrainServerStandInOptions = {},
): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  const transport = endpoint.inputs.fetch;
  Object.defineProperty(endpoint.inputs, 'fetch', {
    value: ((url, init) => {
      const target = new URL(url);
      return target.origin === BRAIN_SERVER
        ? Promise.resolve(brainServerAnswer(target, options))
        : transport(url, init);
    }) satisfies typeof transport,
  });
}

export function documentConnections(): string[] {
  return socketsOpened
    .map((url) => new URL(url))
    .filter(
      (url) => url.origin === BRAIN_SERVER.replace('http', 'ws') && url.pathname === '/collab',
    )
    .map((url) => url.pathname);
}
