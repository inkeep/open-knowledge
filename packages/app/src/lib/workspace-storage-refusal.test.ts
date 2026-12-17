import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { PrincipalSuccessSchema } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, it } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import {
  brainPrincipalFor,
  brainPrincipalOverStorageLimit,
} from './brain-role-principal.test-helper';
import { storageLimitRefusing } from './workspace-storage-refusal';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

afterEach(() => {
  setBrowserBrainId(null);
});

function bind(principal: Parameters<typeof bindBrowserBrainPrincipal>[0]) {
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(principal);
}

describe('which storage limit refuses an action, read from the brain capabilities', () => {
  it('names the files limit for a new page and nothing for an upload when only files are over', () => {
    bind(brainPrincipalOverStorageLimit('editor', 'documentStorage'));

    expect(storageLimitRefusing('createDocuments')).toBe('documentStorage');
    expect(storageLimitRefusing('upload')).toBeNull();
  });

  it('names the assets limit for an upload and nothing for a new page when only assets are over', () => {
    bind(brainPrincipalOverStorageLimit('editor', 'assetStorage'));

    expect(storageLimitRefusing('upload')).toBe('assetStorage');
    expect(storageLimitRefusing('createDocuments')).toBeNull();
  });

  it('leaves a Viewer to the role refusal the app already shows', () => {
    bind(brainPrincipalOverStorageLimit('viewer', 'documentStorage'));

    expect(storageLimitRefusing('createDocuments')).toBeNull();
  });

  it('leaves a read-only workspace to the read-only refusal the app already shows', () => {
    bind(
      PrincipalSuccessSchema.parse({
        ...brainPrincipalFor('editor'),
        ...brainCapabilities({
          kind: 'role',
          role: 'editor',
          workspaceReadOnly: true,
          limits: { documentStorage: 'over', assetStorage: 'over' },
        }),
      }),
    );

    expect(storageLimitRefusing('createDocuments')).toBeNull();
    expect(storageLimitRefusing('upload')).toBeNull();
  });

  it('refuses nothing when every action is allowed, as a local brain reports', () => {
    bind(brainPrincipalFor('owner'));

    expect(storageLimitRefusing('createDocuments')).toBeNull();
    expect(storageLimitRefusing('upload')).toBeNull();
  });

  it('refuses nothing before any principal reply is bound', () => {
    expect(storageLimitRefusing('createDocuments')).toBeNull();
  });
});
