import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { buildComposerHandoffInput, buildCreateHandoffInput } from './useHandoffDispatch';

const g = globalThis as { window?: unknown };

const DRAFT_ID = '112f894b-e8d0-41c6-b613-4e1df48b7bda';

const STAGED: readonly AttachmentPart[] = [
  {
    kind: 'path',
    path: `/Users/someone/.openknowledge/chat-attachments/${DRAFT_ID}/06eb7d6a-cloud.pdf`,
    name: 'cloud.pdf',
    attachmentKind: 'file',
    sizeBytes: 2,
  },
];

afterEach(() => {
  delete g.window;
  switchBrainScope({ brainPath: null });
});

test('cloud launch composers preserve the staged identity and parts without a local workspace', () => {
  g.window = { okDesktop: { platform: 'darwin' } };
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId:
        parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Cloud notes',
  });

  const ask = buildComposerHandoffInput({
    workspace: null,
    documentPath: null,
    instruction: 'Read this',
    mentions: [],
    attachments: STAGED,
    attachmentDraftId: DRAFT_ID,
  });
  const create = buildCreateHandoffInput({
    workspace: null,
    description: 'Read this',
    scenario: 'existing-repo',
    mentions: [],
    attachments: STAGED,
    attachmentDraftId: DRAFT_ID,
  });

  expect(ask).toMatchObject({ projectDir: '', attachments: STAGED, attachmentDraftId: DRAFT_ID });
  expect(create).toMatchObject({
    projectDir: '',
    attachments: STAGED,
    attachmentDraftId: DRAFT_ID,
  });
});

test('cloud launch composers name the brain by the workspace and brain in its address', () => {
  g.window = { okDesktop: { platform: 'darwin' } };
  switchBrainScope({ brainPath: '/acme/field-notes' });
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId:
        parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Field notes',
  });

  const create = buildCreateHandoffInput({
    workspace: null,
    description: 'Draft the launch post',
    scenario: 'existing-repo',
    mentions: [],
  });
  const ask = buildComposerHandoffInput({
    workspace: null,
    documentPath: null,
    instruction: 'Draft the launch post',
    mentions: [],
  });
  const local = buildCreateHandoffInput({
    workspace: { contentDir: '/Users/someone/notes', pathSeparator: '/' },
    description: 'Draft the launch post',
    scenario: 'existing-repo',
    mentions: [],
  });

  expect(create?.brainName).toBe('acme/field-notes');
  expect(ask?.brainName).toBe('acme/field-notes');
  expect(local?.brainName).toBeUndefined();
});
