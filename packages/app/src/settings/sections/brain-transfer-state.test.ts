import { describe, expect, test } from 'vitest';
import {
  type TransferPreview,
  type TransferWorkspace,
  transferDestinationView,
  transferLosesAccess,
  transferRows,
  understoodTransferPreview,
} from './brain-transfer-state';

function preview(
  audience: TransferPreview['audience'],
  affected: TransferPreview['affected'],
): Pick<TransferPreview, 'audience' | 'affected'> {
  return { audience, affected };
}

describe('who keeps access, by kind of person', () => {
  test('a private brain staying private lists who keeps and who loses, in the order the preview gives', () => {
    const read = preview('restricted', [
      'keeps_role',
      'keeps_documents',
      'loses_access',
      'loses_documents',
    ]);
    expect(transferRows(read)).toEqual([
      'keeps_role',
      'keeps_documents',
      'loses_access',
      'loses_documents',
    ]);
    expect(transferLosesAccess(read)).toBe(true);
  });

  test('a brain opening to everyone in the target starts with the whole target and lists only losses after it', () => {
    expect(
      transferRows(
        preview('team', ['keeps_role', 'keeps_documents', 'loses_access', 'loses_documents']),
      ),
    ).toEqual(['everyone_in_target', 'loses_access', 'loses_documents']);
  });

  test('a brain open to its workspace staying open lists one loss row for everyone of that workspace outside the target, people added to it included', () => {
    expect(
      transferRows(
        preview('team', [
          'keeps_role',
          'keeps_documents',
          'loses_access',
          'loses_workspace_access',
          'loses_documents',
        ]),
      ),
    ).toEqual(['everyone_in_target', 'loses_workspace_access', 'loses_documents']);
  });

  test('a brain becoming private lists the old workspace people it was open to', () => {
    expect(
      transferRows(preview('restricted', ['keeps_role', 'loses_access', 'loses_workspace_access'])),
    ).toEqual(['keeps_role', 'loses_access', 'loses_workspace_access']);
  });

  test('when nobody loses access, one row says everyone keeps it and the transfer is not a loss', () => {
    for (const audience of ['restricted', 'team'] as const)
      for (const affected of [[], ['keeps_role'], ['keeps_role', 'keeps_documents']] as const) {
        const read = preview(audience, [...affected]);
        expect(transferRows(read)).toEqual(['everyone_keeps']);
        expect(transferLosesAccess(read)).toBe(false);
      }
  });

  test('losing only some files counts as losing access', () => {
    expect(transferLosesAccess(preview('team', ['loses_documents']))).toBe(true);
  });
});

describe('a preview this version cannot fully read', () => {
  const read = {
    brainId: 'b1',
    workspaceId: 'ws_target',
    preview: 'p1',
  };

  test('is refused when it names an audience or a kind of person this version does not know', () => {
    expect(
      understoodTransferPreview({ ...read, audience: 'organization', affected: ['keeps_role'] }),
    ).toBeNull();
    expect(
      understoodTransferPreview({
        ...read,
        audience: 'restricted',
        affected: ['keeps_role', 'loses_guest_access'],
      }),
    ).toBeNull();
  });

  test('is kept whole when every value is known', () => {
    expect(
      understoodTransferPreview({
        ...read,
        audience: 'team',
        affected: ['keeps_role', 'loses_documents'],
      }),
    ).toEqual({ ...read, audience: 'team', affected: ['keeps_role', 'loses_documents'] });
  });
});

describe('the destination a transfer offers first', () => {
  const target = (id: string, createdAt: string) =>
    ({ id, createdAt, name: id, alias: id }) as TransferWorkspace;
  const oldest = target('ws_b', '2025-01-01T00:00:00.000Z');
  const tiedLater = target('ws_a', '2025-01-01T00:00:00.000Z');
  const newest = target('ws_c', '2026-06-01T00:00:00.000Z');

  test('preselects the workspace created first, whatever order the list gives', () => {
    for (const listed of [
      [newest, oldest],
      [oldest, newest],
    ])
      expect(transferDestinationView({ kind: 'none' }, listed)).toEqual({
        kind: 'available',
        workspace: oldest,
      });
  });

  test('preselects the lower workspace ID among workspaces created at the same moment', () => {
    expect(transferDestinationView({ kind: 'none' }, [newest, oldest, tiedLater])).toEqual({
      kind: 'available',
      workspace: tiedLater,
    });
  });

  test('keeps a chosen destination that is still a target', () => {
    expect(
      transferDestinationView({ kind: 'pinned', workspace: newest }, [newest, oldest]),
    ).toEqual({ kind: 'available', workspace: newest });
  });
});
