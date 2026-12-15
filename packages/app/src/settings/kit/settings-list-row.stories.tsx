import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, waitFor } from 'storybook/test';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { Badge } from '@/components/ui/base-badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  SettingsActionGroup,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
  SettingsRowTruncatedText,
} from './settings-action-row';
import { SettingsEmpty } from './settings-empty';
import {
  SettingsListFinder,
  SettingsListFinderResults,
  SettingsListFinderSearch,
  useSettingsListFinderMatch,
} from './settings-list-finder';
import { SettingsLinkRow, SettingsList, SettingsListRow } from './settings-list-row';
import { SettingsSectionLayout } from './settings-section-layout';

interface StoryBrain {
  readonly name: string;
  readonly alias: string;
  readonly role: string;
  readonly settingUp?: boolean;
}

const BRAINS: readonly StoryBrain[] = [
  { name: 'Atwater Vineyards', alias: 'atwater-vineyards', role: 'Owner' },
  { name: 'Cellar log', alias: 'cellar-log', role: 'Editor' },
  { name: 'Tasting notes', alias: 'tasting-notes', role: 'Viewer' },
  { name: 'Harvest 2026', alias: 'harvest-2026', role: 'Owner', settingUp: true },
];

function BrainResults({ onOpen }: { readonly onOpen: (name: string) => void }) {
  const matches = useSettingsListFinderMatch();
  const shown = BRAINS.filter((brain) => matches(brain.name));
  return (
    <SettingsListFinderResults found={shown.length > 0} emptyLabel="No matching brains">
      <SettingsList label="Brains">
        {shown.map((brain) =>
          brain.settingUp === true ? (
            <SettingsListRow key={brain.alias} value={brain.role}>
              <SettingsRowLabel
                label={
                  <span className="flex min-w-0 items-center gap-3 text-muted-foreground">
                    <SettingsRowTruncatedText>{brain.name}</SettingsRowTruncatedText>
                    <Badge variant="gray">Setting up</Badge>
                  </span>
                }
              />
            </SettingsListRow>
          ) : (
            <SettingsLinkRow
              key={brain.alias}
              value={brain.role}
              render={
                <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the row's children into this anchor.
                  href={`/wine-notes/${brain.alias}/~/settings/general`}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpen(brain.name);
                  }}
                />
              }
            >
              <SettingsRowLabel
                label={<SettingsRowTruncatedText>{brain.name}</SettingsRowTruncatedText>}
              />
            </SettingsLinkRow>
          ),
        )}
      </SettingsList>
    </SettingsListFinderResults>
  );
}

function BrainList({ onOpen }: { readonly onOpen: (name: string) => void }) {
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="storage.byBrain" hideTitle>
        <SettingsListFinder>
          <SettingsListFinderSearch label="Find a brain" />
          <BrainResults onOpen={onOpen} />
        </SettingsListFinder>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/List',
  component: BrainList,
  subcomponents: {
    SettingsList,
    SettingsLinkRow,
    SettingsListRow,
    SettingsListFinder,
    SettingsListFinderSearch,
    SettingsListFinderResults,
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A list of things in a workspace, such as its brains, with a search box that filters it. A row that opens something is a link with a chevron; a row that cannot be opened yet shows why. When nothing matches, the list gives way to a message.',
      },
    },
  },
  args: { onOpen: fn() },
} satisfies Meta<typeof BrainList>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Filters: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole('searchbox', { name: 'Find a brain' }), 'cellar');
    await expect(await canvas.findByRole('link', { name: /Cellar log/ })).toBeVisible();
    await waitFor(() => expect(canvas.queryByText('Atwater Vineyards')).toBeNull());
  },
};

export const NoMatches: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole('searchbox', { name: 'Find a brain' }), 'merlot');
    await waitFor(() => expect(canvas.getByRole('status')).toHaveTextContent('No matching brains'));
  },
};

export const Empty: Story = {
  render: () => (
    <div className="max-w-xl">
      <SettingsEmpty
        icon={BrainIcon}
        title="No brains yet"
        description="Brains in this workspace show up here."
      />
    </div>
  ),
};

export const Loading: Story = {
  render: () => (
    <div aria-busy="true" className="flex max-w-xl flex-col gap-6">
      <Skeleton className="h-8 w-full" />
      <SettingsActionGroup>
        <SettingsActionRowSkeleton value="short" />
        <SettingsActionRowSkeleton value="short" />
        <SettingsActionRowSkeleton value="short" />
      </SettingsActionGroup>
    </div>
  ),
};
