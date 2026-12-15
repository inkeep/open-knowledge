import type {
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
  CloudAssetWriteResult,
  CloudAssetWriteTarget,
  CloudLocalRender,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, onTestFinished, vi } from 'vitest';
import { installDesktopWindowClients } from '@/cloud-web/desktop-window/start-desktop-window';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
  type StandInRequest,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { _resetLocalRender } from '@/lib/local-render';
import { assetIdOf, pathOfAssetId } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';

const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const BRAIN_ID =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

export const SHOWN_CLOUD_BRAIN: CloudBrainRef = {
  host: 'cloud',
  account: { server: SERVER, accountId: 'acct-ada' },
  workspaceId: 'wsp-field',
  brainId: BRAIN_ID,
};

const LINK_LIFETIME_MS = 15 * 60_000;

export type LinkFor = (path: string, read: number) => string | null;

export const SHOWN_BRAIN_VIEW: WindowView = {
  kind: 'brain',
  brain: SHOWN_CLOUD_BRAIN,
  name: 'Field notes',
};

export interface DesktopWriteCall {
  readonly file: File;
  readonly target: CloudAssetWriteTarget;
}

type LocalRenderAnswer = (asked: number) => Promise<CloudLocalRender | null>;

export interface WindowLocalFiles {
  renderLocally(answer: CloudLocalRender | null | LocalRenderAnswer): void;
  asks(): number;
  seed(entries: readonly CloudAssetStatusEntry[]): void;
  emit(event: CloudAssetStatusEvent): void;
  mainCanAnswerAgain(): void;
  readonly writes: readonly DesktopWriteCall[];
}

export interface CloudMediaWindowOptions {
  readonly windowKind?: 'main' | 'note';
  readonly reportApplied?: boolean;
}

export interface CloudMediaWindow {
  readonly endpoint: LocalEndpointStandIn;
  readonly local: WindowLocalFiles;
  applyReport(view: WindowView): void;
  answerLinks(linkFor: LinkFor): void;
  refuseVersionReads(): void;
  linkReads(): readonly StandInRequest[];
  linkReadsOf(path: string): number;
}

function notFound(message: string): Response {
  const refused = publicApiErrorEnvelope('NOT_FOUND', message);
  return new Response(refused.body, { status: refused.status, headers: refused.headers });
}

function isLinkRead(request: StandInRequest): boolean {
  return request.url.pathname === `/v1/brains/${BRAIN_ID}/assets/lookup`;
}

function windowLocalFiles(): {
  readonly files: WindowLocalFiles;
  readonly members: Partial<OkDesktopBridge['cloud']>;
} {
  const statusListeners = new Set<(event: CloudAssetStatusEvent) => void>();
  const localFilesListeners = new Set<() => void>();
  const writes: DesktopWriteCall[] = [];
  let answer: LocalRenderAnswer = async () => null;
  let asked = 0;
  let seeded: readonly CloudAssetStatusEntry[] = [];
  const emit = (event: CloudAssetStatusEvent) => {
    for (const listener of statusListeners) listener(event);
  };
  return {
    files: {
      renderLocally(next) {
        answer = typeof next === 'function' ? next : async () => next;
      },
      asks: () => asked,
      seed(entries) {
        seeded = entries;
      },
      emit,
      mainCanAnswerAgain: () => {
        for (const listener of localFilesListeners) listener();
      },
      writes,
    },
    members: {
      localRender: () => {
        asked += 1;
        return answer(asked);
      },
      onLocalFilesChanged: (listener) => {
        localFilesListeners.add(listener);
        return () => {
          localFilesListeners.delete(listener);
        };
      },
      assetStatusSeed: async () => seeded,
      onAssetStatus: (listener) => {
        statusListeners.add(listener);
        return () => {
          statusListeners.delete(listener);
        };
      },
      getFolderState: async () => null,
      onFolderState: () => () => {},
      writeAsset: async (file, target): Promise<CloudAssetWriteResult> => {
        writes.push({ file, target });
        return {
          ok: true,
          path: target.folder ? `${target.folder}/${file.name}` : file.name,
          deduped: false,
        };
      },
    },
  };
}

export function showCloudBrainInDesktopWindow(
  options: CloudMediaWindowOptions = {},
): CloudMediaWindow {
  const windowKind = options.windowKind ?? 'main';
  const endpoint = createLocalEndpointStandIn();
  const local = windowLocalFiles();
  installDesktopBridgeStandIn({
    windowKind,
    localEndpoint: endpoint.inputs.endpoint,
    otherMembers: {
      platform: 'darwin',
      config: {
        cloudServer: SERVER,
        homeDirectory: '/Users/ada',
        ptyAvailable: false,
      } as unknown as OkDesktopBridge['config'],
      cloud: {
        backgroundHost: { ...endpoint.inputs.backgroundHost, start: async () => null },
        onCloseBlocked: () => () => {},
        ...local.members,
      } as unknown as OkDesktopBridge['cloud'],
    },
  });
  const bridge = window.okDesktop ?? expect.unreachable('the bridge stand-in installed a bridge');
  installDesktopWindowClients(bridge, {
    fetch: endpoint.inputs.fetch,
    WebSocket: endpoint.inputs.WebSocket,
  });
  enterBrain({ brain: SHOWN_CLOUD_BRAIN, name: 'Field notes' });
  if (windowKind === 'main' && options.reportApplied !== false) noteAppliedReport(SHOWN_BRAIN_VIEW);
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    _resetAppliedWindowView();
    _resetLocalRender();
    _resetAssetUploadStatus();
    queryClient.clear();
  });
  const readsByPath = new Map<string, number>();
  return {
    endpoint,
    local: local.files,
    applyReport: noteAppliedReport,
    answerLinks(linkFor) {
      endpoint.answerCloud('brains.assets.lookup', (request): AssetItem | Response => {
        const path = new URL(request.url).searchParams.get('path') ?? '';
        const read = (readsByPath.get(path) ?? 0) + 1;
        readsByPath.set(path, read);
        const link = linkFor(path, read);
        if (link === null) return notFound('Asset not found');
        return assetItem(path, {
          id: assetIdOf(path),
          link,
          expiresAt: new Date(Date.now() + LINK_LIFETIME_MS).toISOString(),
        });
      });
      endpoint.answerCloud('brains.assets.versions.get', (request): AssetVersion | Response => {
        const url = new URL(request.url);
        const [, assetId = '', version = ''] = (
          /\/assets\/([^/]+)\/versions\/([^/]+)$/.exec(url.pathname) ?? []
        ).map(decodeURIComponent);
        const path = pathOfAssetId(assetId);
        if (path === undefined) return notFound('Asset not found');
        const key = `${path}@${version}`;
        const read = (readsByPath.get(key) ?? 0) + 1;
        readsByPath.set(key, read);
        const link = linkFor(key, read);
        if (link === null) return notFound('Version not found');
        const stored: AssetVersion = {
          brainId: BRAIN_ID,
          assetId,
          name: path.split('/').pop() ?? path,
          version,
          etag: `"${key}"`,
          size: 1,
          contentType: 'image/png',
          assetClass: 'png',
          source: 'upload',
          createdBy: { userId: 'acct-ada', name: 'Ada', image: null, email: '' },
          actor: null,
          createdAt: new Date(0).toISOString(),
          current: false,
          restoredFrom: null,
        };
        return url.searchParams.get('includeDownloadLink') === 'true'
          ? {
              ...stored,
              link,
              expiresAt: new Date(Date.now() + LINK_LIFETIME_MS).toISOString(),
            }
          : stored;
      });
    },
    refuseVersionReads() {
      endpoint.answerCloud('brains.assets.versions.get', () => notFound('Version not found'));
    },
    linkReads: () => endpoint.requests.filter(isLinkRead),
    linkReadsOf: (path) => readsByPath.get(path) ?? 0,
  };
}

export interface ContentHost {
  link(body: BlobPart, type: string): string;
  expiredLink(): string;
  goneLink(): string;
}

export function stubContentHost(): ContentHost {
  const answers = new Map<string, () => Response>();
  let issued = 0;
  const pass = globalThis.fetch;
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const answer = answers.get(url);
      return answer === undefined ? pass(input, init) : Promise.resolve(answer());
    });
  onTestFinished(() => spy.mockRestore());
  const issue = (answer: () => Response): string => {
    issued += 1;
    const url = `https://content.example/v1/${BRAIN_ID}/link-${issued}`;
    answers.set(url, answer);
    return url;
  };
  return {
    link: (body, type) =>
      issue(
        () =>
          new Response(new Blob([body], { type }), {
            headers: {
              'Content-Type': type,
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length',
            },
          }),
      ),
    goneLink: () =>
      issue(
        () =>
          new Response('gone', {
            status: 404,
            headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' },
          }),
      ),
    expiredLink: () =>
      issue(
        () =>
          new Response('expired', {
            status: 403,
            headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' },
          }),
      ),
  };
}

export function objectLink(bytes: BlobPart, type: string): string {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  onTestFinished(() => URL.revokeObjectURL(url));
  return url;
}

export function deadObjectLink(): string {
  const url = URL.createObjectURL(new Blob(['gone'], { type: 'application/octet-stream' }));
  URL.revokeObjectURL(url);
  return url;
}

export function wavBytes(): Uint8Array<ArrayBuffer> {
  const samples = 800;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let index = 0; index < text.length; index++)
      view.setUint8(at + index, text.charCodeAt(index));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  ascii(36, 'data');
  view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  return bytes;
}

export function onePagePdf(): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

export const PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
