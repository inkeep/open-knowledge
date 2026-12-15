import { WORKSPACE_ROLES } from '@inkeep/openknowledge-core/public-api-values';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, waitFor, within } from 'storybook/test';
import {
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@/components/ui/base-dropdown-menu';
import { SettingsMemberRole } from './settings-member-role';

type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

const ROLE_NAMES: Readonly<Record<WorkspaceRole, string>> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

const ASSIGNABLE_ROLES: readonly WorkspaceRole[] = ['admin', 'member'];

function MemberRole({
  editable,
  busy,
  raisedBy,
  onRoleChange,
}: {
  readonly editable: boolean;
  readonly busy: boolean;
  readonly raisedBy?: string;
  readonly onRoleChange: (role: string) => void;
}) {
  const [role, setRole] = useState<WorkspaceRole>('member');
  const roleName = ROLE_NAMES[role];
  if (!editable) return <SettingsMemberRole label={roleName} raisedBy={raisedBy} />;
  return (
    <SettingsMemberRole
      label={roleName}
      raisedBy={raisedBy}
      menu={{
        triggerLabel: `${roleName}, role for Jo Park`,
        busy,
        content: (
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuRadioGroup
              aria-label="Role"
              value={role}
              onValueChange={(next) => {
                const picked = WORKSPACE_ROLES.find((candidate) => candidate === next);
                if (picked === undefined) return;
                setRole(picked);
                onRoleChange(picked);
              }}
            >
              {ASSIGNABLE_ROLES.map((option) => (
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

const meta = {
  title: 'Settings kit/Member role',
  component: MemberRole,
  subcomponents: { SettingsMemberRole },
  parameters: {
    docs: {
      description: {
        component:
          'A person’s role in a members list. Someone allowed to change it gets a menu of roles; everyone else sees the role as plain text in the same place. A dot marks a role that the workspace raises, as when everyone in it can edit a brain.',
      },
    },
  },
  args: { editable: true, busy: false, onRoleChange: fn() },
} satisfies Meta<typeof MemberRole>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithMenu: Story = {};

export const OpensMenu: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Member, role for Jo Park' }));
    const page = within(canvasElement.ownerDocument.body);
    const admin = await page.findByRole('menuitemradio', { name: 'Admin' });
    await waitFor(() => expect(admin).toBeVisible(), { timeout: 3000 });
  },
};

export const Busy: Story = { args: { busy: true } };

export const Fixed: Story = { args: { editable: false } };

export const RaisedByWorkspace: Story = { args: { editable: false, raisedBy: 'Wine notes' } };
