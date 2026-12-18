import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import {
  AttachmentFolderUnansweredError,
  brainAttachmentFolder,
} from './brain-attachment-folder.ts';

function response(answer: unknown) {
  return createPublicApiClient({
    origin: 'https://brain.test',
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    fetch: async () => Response.json(answer),
  });
}

test('the CLI uses the active folder default supplied by a brain with unreadable settings', async () => {
  const api = response({
    settings: {
      'content.attachmentFolderPath': {
        value: './media',
        source: 'unreadable',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
      },
    },
    unreadable: { file: 'config.yml', line: 3, column: 3, message: 'Invalid YAML' },
  });
  await expect(brainAttachmentFolder(api, 'local')).resolves.toBe('./media');
});

test('the CLI refuses a brain answer without change capabilities', async () => {
  const api = response({
    settings: {
      'content.attachmentFolderPath': {
        value: './media',
        source: 'chosen',
        canChange: true,
        changeBlocked: null,
      },
    },
  });
  await expect(brainAttachmentFolder(api, 'local')).rejects.toBeInstanceOf(
    AttachmentFolderUnansweredError,
  );
});
