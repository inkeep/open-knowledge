import { Trans } from '@lingui/react/macro';
import { createContext, type ReactNode, use } from 'react';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Badge } from '@/components/ui/base-badge';
import { TableCell } from '@/components/ui/table';
import { SettingsPersonCell } from './settings-person-cell';
import { SettingsTable, SettingsTableActionsHead, SettingsTableHead } from './settings-table';

interface SettingsMember {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
}

const MembersTableViewerContext = createContext<string | null>(null);

export function selfFirstThenName(accountId: string) {
  return (a: SettingsMember, b: SettingsMember) =>
    Number(b.userId === accountId) - Number(a.userId === accountId) ||
    (a.name || a.email).localeCompare(b.name || b.email);
}

export function SettingsMembersTable({
  caption,
  accountId,
  children,
}: {
  readonly caption: ReactNode;
  readonly accountId: string;
  readonly children: ReactNode;
}) {
  return (
    <MembersTableViewerContext value={accountId}>
      <SettingsTable caption={caption} className="table-fixed">
        {children}
      </SettingsTable>
    </MembersTableViewerContext>
  );
}

export function SettingsMembersTableNameHead() {
  return (
    <SettingsTableHead>
      <Trans>Name</Trans>
    </SettingsTableHead>
  );
}

export function SettingsMembersTableRoleHead() {
  return (
    <SettingsTableHead className="w-28 sm:w-40">
      <Trans>Role</Trans>
    </SettingsTableHead>
  );
}

export function SettingsMembersTableActionsHead() {
  return (
    <SettingsTableActionsHead className="w-14 sm:w-16">
      <Trans>Actions</Trans>
    </SettingsTableActionsHead>
  );
}

export function SettingsMembersTablePerson({
  member,
  deactivated = false,
}: {
  readonly member: SettingsMember;
  readonly deactivated?: boolean;
}) {
  const accountId = use(MembersTableViewerContext);
  if (accountId === null)
    throw new Error('A members table person renders inside a SettingsMembersTable.');
  const name = member.name || member.email;
  return (
    <TableCell>
      <SettingsPersonCell
        avatar={
          <PersonAvatar seed={member.email} name={name} image={member.image} className="size-7" />
        }
        name={name}
        muted={deactivated}
        tag={
          deactivated ? (
            <Badge variant="gray" size="sm">
              <Trans>Deactivated</Trans>
            </Badge>
          ) : member.userId === accountId ? (
            <Badge variant="gray" size="sm">
              <Trans>You</Trans>
            </Badge>
          ) : null
        }
        detail={member.email}
      />
    </TableCell>
  );
}
