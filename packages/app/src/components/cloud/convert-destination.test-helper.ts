import { vi } from 'vitest';
import type { CloudConvertReadyPreview } from '@/lib/cloud-convert';

export const READY_PREVIEW: CloudConvertReadyPreview = {
  ok: true,
  projectName: 'Team Notes',
  projectKind: 'folder',
  folder: '/Users/me/Team Notes',
  account: { email: 'me@example.com', origin: 'https://cloud.example' },
  workspaces: [
    {
      workspaceId: 'ws-acme',
      name: 'Acme',
      alias: 'acme',
      kind: 'team',
      canCreate: true,
      readOnly: false,
    },
  ],
  moves: [],
  staysLocal: [],
  blockers: [],
  waiting: [],
  privateCommentsFromOthers: 0,
  maxFileBytes: 20 * 1024 * 1024,
};

export function pickerBridge(workspaces: CloudConvertReadyPreview['workspaces']) {
  return {
    cloud: {
      convertAliasPreview: vi.fn(async () => ({ ok: true as const, alias: 'team-notes' })),
      convertPreview: vi.fn(async () => ({ ...READY_PREVIEW, workspaces })),
      convertStart: vi.fn(async () => ({ ok: true as const, attemptId: 'attempt-1' })),
      convertStatus: vi.fn(async () => null),
      convertStop: vi.fn(async () => {}),
      convertDismiss: vi.fn(async () => {}),
    },
  };
}
