import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  type BrainAccess,
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { useBrainCapacityNotice } from '@/lib/brain-capacity-notice';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  markDocRefusedForStorage,
  resetBrainStorageStoreForTests,
} from '@/lib/brain-storage-store';
import { fileOpsWaitForSetup, getFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { canEditDocument, hasDocumentEditAccess, useDocumentAccess } from './document-access';
import { markReadOnlyDocumentProvider } from './read-only-document';

const BRAIN_ID = 'brn_edit_access_matrix';

const FILE_ACCESS: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('handbook/notes.md'),
  documentPath: 'handbook/notes',
  docExt: '.md',
  principalId: 'principal-reader',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function providerDouble(): HocuspocusProvider {
  return { document: new Y.Doc() } as unknown as HocuspocusProvider;
}

const ordinaryProvider = providerDouble();
const readOnlyProvider = providerDouble();
markReadOnlyDocumentProvider(readOnlyProvider);

const HINTS = {
  none: null,
  editor: brainPrincipalFor('editor', 'principal-matrix'),
  viewer: brainPrincipalFor('viewer', 'principal-matrix'),
  commenter: {
    ...brainPrincipalFor('viewer', 'principal-matrix'),
    capabilities: {
      ...brainCapabilities({
        kind: 'role',
        role: 'viewer',
        workspaceReadOnly: false,
      }).capabilities,
      comment: { allowed: true, reasons: [] },
    },
  },
} as const satisfies Record<string, Principal | null>;

const ENTRIES = {
  none: null,
  editor: { canEdit: true, canComment: true },
  viewer: { canEdit: false, canComment: false },
  commenter: { canEdit: false, canComment: true },
} as const satisfies Record<string, BrainAccess | null>;

type Hint = keyof typeof HINTS;
type Entry = keyof typeof ENTRIES;
const OPEN_STATES = {
  open: BRAIN_OPEN,
  checking: { phase: 'checking', done: 1, total: 3 },
  failed: {
    phase: 'failed',
    failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  },
} as const satisfies Record<string, BrainOpenState>;

type Phase = keyof typeof OPEN_STATES;

export interface Inputs {
  readonly entry: Entry;
  readonly hint: Hint;
  readonly host?: 'cloud' | 'local';
  readonly fileView?: boolean;
  readonly fileCapabilities?: FileAccess['capabilities'];
  readonly readOnlyProvider?: boolean;
  readonly updateRequired?: boolean;
  readonly phase?: Phase;
  readonly pendingBrain?: boolean;
}

interface Reading {
  readonly doc: string;
  readonly chrome: string;
  readonly capacity: string;
}

function shown(access: ReturnType<typeof useDocumentAccess>): string {
  const edits = `${access.canEdit ? 'E' : '-'}${access.canComment ? 'C' : '-'}`;
  return access.writeHold === null ? edits : `${edits}:${access.writeHold}`;
}

function Probe({
  provider,
  readings,
}: {
  readonly provider: HocuspocusProvider;
  readonly readings: Reading[];
}) {
  const doc = useDocumentAccess(provider);
  const chrome = useDocumentAccess();
  const capacity = useBrainCapacityNotice();
  readings.push({
    doc: shown(doc),
    chrome: shown(chrome),
    capacity: capacity === null ? 'n' : 'y',
  });
  return null;
}

function filesShown(): string {
  const files = getFileOpsCapabilities();
  if (!files.createPage) return 'view-only';
  if (fileOpsWaitForSetup()) return 'setting-up';
  return files.createFolder ? 'all' : 'unexpected';
}

export function enter(inputs: Inputs): string {
  const provider = inputs.readOnlyProvider === true ? readOnlyProvider : ordinaryProvider;
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  if (inputs.host !== 'local') {
    document.head.append(meta);
    onTestFinished(() => meta.remove());
  }
  act(() => {
    setBrowserBrainId(null);
    setBrowserBrainId(BRAIN_ID);
    const principal = HINTS[inputs.hint];
    if (principal !== null) bindBrowserBrainPrincipal(principal);
    setBrowserBrainEntryAccess(ENTRIES[inputs.entry]);
    if (inputs.updateRequired === true)
      reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' });
    setBrainOpenState(OPEN_STATES[inputs.phase ?? 'open']);
    presentPendingBrain(inputs.pendingBrain === true ? BRAIN_ID : null);
  });
  const readings: Reading[] = [];
  render(
    <FileAccessContext
      value={
        inputs.fileView === true
          ? { ...FILE_ACCESS, capabilities: inputs.fileCapabilities ?? FILE_ACCESS.capabilities }
          : null
      }
    >
      <Probe provider={provider} readings={readings} />
    </FileAccessContext>,
  );
  const seen = readings.at(-1);
  if (seen === undefined) throw new Error('the probe did not render');
  const answer = [
    `doc=${seen.doc}`,
    `chrome=${seen.chrome}`,
    `canEdit=${canEditDocument(provider) ? 'y' : 'n'}`,
    `hasEdit=${hasDocumentEditAccess(provider) ? 'y' : 'n'}`,
    `files=${filesShown()}`,
    `capacity=${seen.capacity}`,
  ].join(' ');
  return answer;
}

export function resetEditAccessInputsAround(): void {
  beforeAll(() => {
    markDocRefusedForStorage('handbook/notes');
  });

  afterEach(() => {
    cleanup();
    act(() => {
      setBrowserBrainId(null);
      setBrainOpenState(BRAIN_OPEN);
      presentPendingBrain(null);
      resetAppUpdateRequiredForTests();
    });
  });

  afterAll(() => {
    resetBrainStorageStoreForTests();
  });
}

export const STATES = {
  editor: { entry: 'editor', hint: 'editor' },
  viewer: { entry: 'viewer', hint: 'viewer' },
  commenter: { entry: 'commenter', hint: 'commenter' },
  loading: { entry: 'none', hint: 'none' },
} as const satisfies Record<string, Pick<Inputs, 'entry' | 'hint'>>;
