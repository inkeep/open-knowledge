import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { onTestFinished } from 'vitest';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from './brain-role-principal.test-helper';
import type { CloudBrainRef } from './data/clients/clients';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('http://127.0.0.1:1'));
export const BRAIN_ID = issued(parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'));
export const OTHER_BRAIN_ID = issued(parseCloudBrainId('5d0c7a9e-3f42-4b1e-9a6d-2c8e1f7b4a30'));

const ACCOUNT_ID = 'account-a';

const BRAIN_SERVER: BrainServer = {
  serverInstanceId: 'server-instance',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: false,
    comments: false,
    search: false,
    uploads: false,
    trash: false,
    deleteUndo: false,
    linkGraph: false,
    agentThreads: false,
    skillMoves: false,
  },
  collaborationKeepAlive: null,
  uploadLimits: null,
  trashRetentionDays: null,
  editorOpenByteLimit: null,
};

export type CloudReadFault = 'none' | 'server-503' | 'server-401' | 'principal-unreachable';

export interface ServerRead {
  readonly brainId: string;
  readonly fault: CloudReadFault;
}

export interface CloudBrainWindow {
  fail(fault: CloudReadFault): void;
  serverReadsOf(brainId: string): ServerRead[];
}

export function collabUrlOf(brainId: string): string {
  return `ws://127.0.0.1:1/brains/${brainId}/collab`;
}

export function cloudBrain(brainId: CloudBrainRef['brainId']): CloudBrainRef {
  return {
    host: 'cloud',
    account: { server: CLOUD_SERVER, accountId: ACCOUNT_ID },
    workspaceId: 'workspace',
    brainId,
  };
}

export function openCloudBrainWindow(): CloudBrainWindow {
  const previous = Object.getOwnPropertyDescriptor(window, 'okDesktop');
  Object.defineProperty(window, 'okDesktop', {
    value: { config: {}, shellWindow: {} },
    configurable: true,
  });
  onTestFinished(() => {
    if (previous === undefined) Reflect.deleteProperty(window, 'okDesktop');
    else Object.defineProperty(window, 'okDesktop', previous);
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  let fault: CloudReadFault = 'none';
  const serverReads: ServerRead[] = [];
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  endpoint.answerCloud('brains.server.get', (request) => {
    const brainId = new URL(request.url).pathname.split('/')[3] ?? '';
    serverReads.push({ brainId, fault });
    if (fault === 'server-503') {
      const refusal = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'unavailable');
      return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
    }
    if (fault === 'server-401') {
      const refusal = publicApiErrorEnvelope('UNAUTHORIZED', 'unauthorized');
      return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
    }
    return BRAIN_SERVER;
  });
  const person = brainPrincipalFor('editor', ACCOUNT_ID);
  endpoint.answerCloud('me.get', () => {
    if (fault === 'principal-unreachable') throw new TypeError('Failed to fetch');
    return accountAnswerFor(person);
  });
  endpoint.answerCloud('brains.get', (request) => {
    if (fault === 'principal-unreachable') throw new TypeError('Failed to fetch');
    return brainAnswerFor(new URL(request.url).pathname.split('/')[3] ?? '', person);
  });
  return {
    fail(next) {
      fault = next;
    },
    serverReadsOf(brainId) {
      return serverReads.filter((read) => read.brainId === brainId);
    },
  };
}
