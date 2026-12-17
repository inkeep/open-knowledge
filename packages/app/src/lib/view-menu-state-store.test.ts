import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { type BrainAccessClassification, brainAccessPermissions } from '@/cloud-web/brain-access';
import { answeredCloudBrain } from '@/cloud-web/brain-entry-state';
import {
  type FileAccess,
  FileAccessContext,
  presentedBrainAccessAt,
  setPresentedBrainAccess,
} from '@/cloud-web/file-access';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, getShownBrain, setBrainDataPath, switchBrainScope } from './brain-scope';
import type { OkDesktopBridge } from './desktop-bridge-types';
import {
  __resetViewMenuStateForTests,
  setViewMenuState,
  terminalAvailable,
  useTerminalAvailable,
} from './view-menu-state-store';

const brainPath = '/team/notes';
const brainId = '11111111-2222-4333-8444-555555555555';
const workspaceId = '33333333-2222-4333-8444-555555555555';
const cloudServer = parseCloudServer('https://cloud.example.test');
if (cloudServer === undefined) throw new Error('Invalid Cloud server fixture');

const desktop = {
  windowKind: 'main',
  config: {
    apiOrigin: '',
    projectPath: '',
    projectKind: 'local',
    cloudProject: null,
    mcpLauncher: 'cloud',
    cloudServer,
    ptyAvailable: true,
  },
  terminal: {},
} as const satisfies Pick<OkDesktopBridge, 'windowKind'> & {
  config: Partial<OkDesktopBridge['config']>;
  terminal: Partial<OkDesktopBridge['terminal']>;
};

function presentAccess(access: BrainAccessClassification, pathname: string) {
  switchBrainScope({ brainPath });
  vi.stubGlobal('window', { okDesktop: desktop, location: { pathname } });
  setBrainDataPath(brainId);
  setBrowserBrainId(brainId);
  const brain = answeredCloudBrain(access, desktop.config.cloudServer);
  if (brain !== null) enterBrain(brain);
  setPresentedBrainAccess(brainPath, access);
  setBrowserBrainEntryAccess(brainAccessPermissions(access));
}

function TerminalAvailability() {
  return String(useTerminalAvailable(window.okDesktop ?? null));
}

function renderedTerminalAvailability(fileAccess: FileAccess | null): string {
  return renderToStaticMarkup(
    createElement(FileAccessContext, { value: fileAccess }, createElement(TerminalAvailability)),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetViewMenuStateForTests();
  switchBrainScope({ brainPath: null });
});

test('offers no docked Terminal to a shared-file viewer without a linked folder', () => {
  const pageAddress = '/team/notes/~/shared';
  const sharedFile = {
    kind: 'file',
    principalId: 'guest',
    workspaceId,
    brainId,
    documentId: '22222222-2222-4333-8444-555555555555',
    documentPath: 'shared',
    docExt: '.md',
    path: storedDocumentPath('shared.md'),
    capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
      .capabilities,
  } as const satisfies BrainAccessClassification;
  presentAccess(sharedFile, pageAddress);

  expect(presentedBrainAccessAt(brainPath)?.kind).toBe('file');
  expect(getShownBrain()).toBeNull();
  expect(terminalAvailable(window.okDesktop ?? null)).toBe(false);
  expect(renderedTerminalAvailability(sharedFile)).toBe('false');
});

test('offers the docked Terminal for a Cloud brain with a bound folder', () => {
  presentAccess(
    {
      kind: 'member',
      principalId: 'member',
      brain: {
        id: brainId,
        workspaceId,
        name: 'Notes',
        alias: 'notes',
        description: '',
        audience: 'team',
        status: 'ready',
        origin: null,
        url: null,
        collabUrl: null,
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
      },
    },
    brainPath,
  );
  setViewMenuState({ terminalCapable: true });

  expect(getShownBrain()?.kind).toBe('cloud');
  expect(terminalAvailable(window.okDesktop ?? null)).toBe(true);
  expect(renderedTerminalAvailability(null)).toBe('true');
});
