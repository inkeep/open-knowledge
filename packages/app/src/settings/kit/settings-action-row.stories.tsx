import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Button } from '@/components/ui/base-button';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
  SettingsViewOnlyRow,
} from './settings-action-row';
import { SettingsSectionLayout } from './settings-section-layout';
import { SettingsUrlValue } from './settings-url-value';

const meta = {
  title: 'Settings kit/Action row',
  subcomponents: {
    SettingsActionGroup,
    SettingsActionRow,
    SettingsReadOnlyRow,
    SettingsViewOnlyRow,
    SettingsActionRowSkeleton,
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'The row every settings group is built from: a label and description on the start side, a value or control on the end side, inside one bordered group. An action row offers a button, a read-only row shows a value, and a view-only row stands in for a control the reader cannot use.',
      },
    },
  },
  args: { onTransfer: fn(), onDelete: fn() },
  render: ({ onTransfer, onDelete }) => (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="brainGeneral.dangerZone">
        <SettingsActionGroup>
          <SettingsActionRow
            entry="brainGeneral.transfer"
            action={
              <Button variant="outline-mono" size="sm" onClick={onTransfer}>
                Transfer
              </Button>
            }
          >
            <SettingsRowLabel />
          </SettingsActionRow>
          <SettingsActionRow
            entry="brainGeneral.delete"
            action={
              <Button variant="destructive" size="sm" aria-label="Delete brain" onClick={onDelete}>
                Delete
              </Button>
            }
          >
            <SettingsRowLabel />
          </SettingsActionRow>
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  ),
} satisfies Meta<{ readonly onTransfer: () => void; readonly onDelete: () => void }>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DangerZone: Story = {};

export const ReadOnly: Story = {
  render: () => (
    <div className="max-w-xl">
      <SettingsActionGroup>
        <SettingsReadOnlyRow entry="profile.email">maya@example.com</SettingsReadOnlyRow>
        <SettingsReadOnlyRow entry="brainGeneral.mcpAddress">
          <SettingsUrlValue path="mcp" copyLabel="Copy MCP address" />
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
    </div>
  ),
};

export const ViewOnly: Story = {
  render: () => (
    <div className="max-w-xl">
      <SettingsActionGroup>
        <SettingsViewOnlyRow
          entry="brainPeople.generalAccess"
          description="Only people added can open"
          value="Only people added"
        />
      </SettingsActionGroup>
    </div>
  ),
};

export const Loading: Story = {
  render: () => (
    <div aria-busy="true" className="max-w-xl">
      <SettingsActionGroup>
        <SettingsActionRowSkeleton />
        <SettingsActionRowSkeleton value="short" />
      </SettingsActionGroup>
    </div>
  ),
};
