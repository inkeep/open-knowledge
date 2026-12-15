import { WORKSPACE_ROLES } from '@inkeep/openknowledge-core/public-api-values';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { MoreHorizontalIcon } from 'lucide-react';
import { useState } from 'react';
import { expect, fn, waitFor, within } from 'storybook/test';
import { PendingPersonAvatar } from '@/components/PersonRow';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { StoryPersonTag } from './settings-kit-story';
import {
  SettingsListFinder,
  SettingsListFinderBar,
  SettingsListFinderResults,
  SettingsListFinderSearch,
  useSettingsListFinderMatch,
} from './settings-list-finder';
import { SettingsMemberRole } from './settings-member-role';
import {
  SettingsMembersTable,
  SettingsMembersTableActionsHead,
  SettingsMembersTableNameHead,
  SettingsMembersTablePerson,
  SettingsMembersTableRoleHead,
  selfFirstThenName,
} from './settings-members-table';
import { SettingsPersonCell } from './settings-person-cell';
import { SettingsSectionLayout } from './settings-section-layout';
import { SettingsTableHeader, SettingsTableSkeleton } from './settings-table';

type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

const ROLE_NAMES: Readonly<Record<WorkspaceRole, string>> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

interface StoryMember {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  readonly deactivated?: boolean;
}

const ACCOUNT_ID = 'user-maya';

const INVITED_EMAIL = 'sam@example.com';

const MEMBERS: readonly StoryMember[] = [
  { userId: 'user-jo', name: 'Jo Park', email: 'jo@example.com', image: null, role: 'admin' },
  {
    userId: ACCOUNT_ID,
    name: 'Maya Okafor',
    email: 'maya@example.com',
    image: null,
    role: 'owner',
  },
  {
    userId: 'user-ines',
    name: 'Inés Duarte',
    email: 'ines@example.com',
    image: null,
    role: 'member',
  },
  {
    userId: 'user-lee',
    name: 'Lee Chen',
    email: 'lee@example.com',
    image: null,
    role: 'member',
    deactivated: true,
  },
];

interface MemberCallbacks {
  readonly onRoleChange: (name: string, role: string) => void;
  readonly onRemove: (name: string) => void;
  readonly onLeave: () => void;
}

function MemberRoleCell({
  member,
  onRoleChange,
}: {
  readonly member: StoryMember;
  readonly onRoleChange: MemberCallbacks['onRoleChange'];
}) {
  const [role, setRole] = useState(member.role);
  const roleName = ROLE_NAMES[role];
  if (member.userId === ACCOUNT_ID) return <SettingsMemberRole label={roleName} />;
  return (
    <SettingsMemberRole
      label={roleName}
      menu={{
        triggerLabel: `${roleName}, role for ${member.name}`,
        content: (
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuRadioGroup
              aria-label="Role"
              value={role}
              onValueChange={(next) => {
                const picked = WORKSPACE_ROLES.find((candidate) => candidate === next);
                if (picked === undefined) return;
                setRole(picked);
                onRoleChange(member.name, ROLE_NAMES[picked]);
              }}
            >
              {WORKSPACE_ROLES.map((option) => (
                <DropdownMenuRadioItem key={option} value={option} closeOnClick>
                  {ROLE_NAMES[option]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        ),
      }}
    />
  );
}

function MemberActions({
  member,
  onRemove,
  onLeave,
}: {
  readonly member: StoryMember;
  readonly onRemove: MemberCallbacks['onRemove'];
  readonly onLeave: MemberCallbacks['onLeave'];
}) {
  const self = member.userId === ACCOUNT_ID;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${member.name}`} />
        }
      >
        <MoreHorizontalIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuGroup>
          {self ? (
            <DropdownMenuItem variant="destructive" onClick={onLeave}>
              Leave workspace
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem variant="destructive" onClick={() => onRemove(member.name)}>
              Remove from workspace
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MembersTable({ onRoleChange, onRemove, onLeave }: MemberCallbacks) {
  const matches = useSettingsListFinderMatch();
  const active = MEMBERS.filter(
    (member) => member.deactivated !== true && matches(member.name, member.email),
  ).sort(selfFirstThenName(ACCOUNT_ID));
  const invited = matches(INVITED_EMAIL);
  const deactivated = MEMBERS.filter(
    (member) => member.deactivated === true && matches(member.name, member.email),
  );
  return (
    <SettingsListFinderResults
      found={active.length > 0 || invited || deactivated.length > 0}
      emptyLabel="No matching members"
    >
      <SettingsMembersTable caption="Members" accountId={ACCOUNT_ID}>
        <SettingsTableHeader>
          <SettingsMembersTableNameHead />
          <SettingsMembersTableRoleHead />
          <SettingsMembersTableActionsHead />
        </SettingsTableHeader>
        <TableBody>
          {active.map((member) => (
            <TableRow noHover key={member.userId}>
              <SettingsMembersTablePerson member={member} />
              <TableCell>
                <MemberRoleCell member={member} onRoleChange={onRoleChange} />
              </TableCell>
              <TableCell>
                <MemberActions member={member} onRemove={onRemove} onLeave={onLeave} />
              </TableCell>
            </TableRow>
          ))}
          {invited ? (
            <TableRow noHover>
              <TableCell>
                <SettingsPersonCell
                  avatar={<PendingPersonAvatar email={INVITED_EMAIL} />}
                  name={INVITED_EMAIL}
                  tag={<StoryPersonTag variant="gray">Invited</StoryPersonTag>}
                  detail="Invited Nov 3 · Expires Nov 10"
                />
              </TableCell>
              <TableCell>
                <SettingsMemberRole label="Member" />
              </TableCell>
              <TableCell />
            </TableRow>
          ) : null}
          {deactivated.map((member) => (
            <TableRow noHover key={member.userId}>
              <SettingsMembersTablePerson member={member} deactivated />
              <TableCell />
              <TableCell />
            </TableRow>
          ))}
        </TableBody>
      </SettingsMembersTable>
    </SettingsListFinderResults>
  );
}

function WorkspaceMembers(callbacks: MemberCallbacks) {
  return (
    <div className="max-w-2xl">
      <SettingsSectionLayout entry="members.people" hideTitle>
        <SettingsListFinder>
          <SettingsListFinderBar>
            <SettingsListFinderSearch label="Find a member" />
          </SettingsListFinderBar>
          <MembersTable {...callbacks} />
        </SettingsListFinder>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Members table',
  component: WorkspaceMembers,
  subcomponents: {
    SettingsMembersTable,
    SettingsMembersTablePerson,
    SettingsTableHeader,
    SettingsTableSkeleton,
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'The people in a workspace or brain, with a search box. Your own row comes first and is tagged You. Someone allowed to change roles gets a role menu on each row; an invitation and a deactivated person stay listed with a tag instead.',
      },
    },
  },
  args: { onRoleChange: fn(), onRemove: fn(), onLeave: fn() },
} satisfies Meta<typeof WorkspaceMembers>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const ChangesRole: Story = {
  play: async ({ args, canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Admin, role for Jo Park' }));
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole('menuitemradio', { name: 'Member' }));
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Member, role for Jo Park' })).toBeVisible(),
    );
    await expect(args.onRoleChange).toHaveBeenCalledWith('Jo Park', 'Member');
  },
};

export const Filters: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole('searchbox', { name: 'Find a member' }), 'sam');
    await waitFor(() => expect(canvas.queryByText('Jo Park')).toBeNull());
    await expect(canvas.getByText(INVITED_EMAIL)).toBeVisible();
  },
};

export const Loading: Story = {
  render: () => (
    <div aria-busy="true" className="max-w-2xl">
      <SettingsTableSkeleton avatars />
    </div>
  ),
};
