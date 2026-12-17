import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { type ShareModeInputs, shareMode } from './share-mode';

const brainSharer = brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false });
const brainViewer = brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false });
const sharedFile = documentCapabilities({ kind: 'file_share', workspaceReadOnly: false });
const brainRoleFile = documentCapabilities({
  kind: 'brain_role',
  role: 'editor',
  workspaceReadOnly: false,
});

const page: ShareModeInputs = {
  documentPath: 'launch-plan',
  file: null,
  settingUp: false,
  brain: brainSharer,
  brainFailed: false,
};

test.each<[string, Partial<ShareModeInputs>, ReturnType<typeof shareMode>]>([
  ['no page', { documentPath: null }, 'hidden'],
  [
    'a file opened through a share, which lets nobody share it on',
    { file: { capabilities: sharedFile.capabilities }, brain: undefined, brainFailed: true },
    'hidden',
  ],
  [
    'a file whose answer lets you share it, once the brain read agrees',
    { file: { capabilities: brainRoleFile.capabilities } },
    'share',
  ],
  [
    'a file that lets you share it, while the brain read is still loading',
    { file: { capabilities: brainRoleFile.capabilities }, brain: undefined },
    'undecided',
  ],
  [
    'a file that lets nobody share it, while the brain read is still loading',
    { file: { capabilities: sharedFile.capabilities }, brain: undefined },
    'hidden',
  ],
  ['a brain still setting up', { settingUp: true, brain: undefined }, 'pending'],
  ['someone who can share', {}, 'share'],
  ['someone who cannot share', { brain: brainViewer }, 'hidden'],
  ['a brain read still loading', { brain: undefined }, 'undecided'],
  ['a failed brain read', { brain: undefined, brainFailed: true }, 'copy'],
  [
    'a brain answer whose capabilities this build cannot read',
    { brain: { capabilities: null } },
    'copy',
  ],
  ['a failed refresh of a brain already read', { brainFailed: true }, 'share'],
  [
    'a failed refresh for someone who cannot share',
    { brain: brainViewer, brainFailed: true },
    'hidden',
  ],
])('%s', (_name, inputs, mode) => {
  expect(shareMode({ ...page, ...inputs })).toBe(mode);
});
