import {
  BRAIN_MEASURE_IDS,
  type BrainMeasureId,
  type MeasureRecord,
  mapMeasures,
} from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import { spaceSegments } from '@/settings/sections/brain-storage-view';
import { SettingsActionGroup, SettingsReadOnlyRow } from './settings-action-row';
import { SettingsMeterRow, SettingsMeterRowSkeleton } from './settings-meter-row';
import { SettingsSectionLayout } from './settings-section-layout';
import { SettingsMeterSwatch, SettingsStackedMeterRow } from './settings-stacked-meter-row';
import { SettingsStorageMeterRow, type StorageAmount } from './settings-storage-meter-row';

const GB = 1_000_000_000;

const MB = 1_000_000;

const BRAIN_USED: Partial<MeasureRecord<BrainMeasureId, number>> = {
  databaseStorage: 342 * MB,
  documentStorage: 182 * MB,
  historyStorage: 96 * MB,
  trashStorage: 41 * MB,
};

const BRAIN_USAGE = mapMeasures(BRAIN_MEASURE_IDS, (id) => ({
  unit: 'bytes',
  used: BRAIN_USED[id] ?? 0,
  limit: null,
  status: 'within',
}));

const BRAIN_LIMIT = GB;

function PlanLimits({
  files,
  assets,
}: {
  readonly files: StorageAmount;
  readonly assets: StorageAmount;
}) {
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout
        entry="storage.planLimits"
        description="Totals update within an hour of a change. Edit history and deleted documents and assets don't count."
      >
        <SettingsActionGroup>
          <SettingsStorageMeterRow
            label="Documents"
            description="Pages and other editable files"
            amount={files}
          />
          <SettingsStorageMeterRow
            label="Assets"
            description="Images, videos, PDFs and other uploads"
            amount={assets}
          />
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  );
}

function BrainCapacity() {
  const { t, i18n } = useLingui();
  const segments = spaceSegments(BRAIN_USAGE);
  const used = formatLocalizedDecimalByteSize(
    segments.reduce((sum, segment) => sum + segment.bytes, 0),
  );
  const amount = `${used} of ${formatLocalizedDecimalByteSize(BRAIN_LIMIT)}`;
  const parts = new Intl.ListFormat(i18n.locale, { style: 'long', type: 'unit' }).format(
    segments.map(
      (segment) => `${t(segment.label)} ${formatLocalizedDecimalByteSize(segment.bytes)}`,
    ),
  );
  return (
    <div className="max-w-xl">
      <SettingsSectionLayout entry="brainStorage.brainCapacity">
        <SettingsActionGroup>
          <SettingsStackedMeterRow
            label="Used"
            value={amount}
            valueText={`${amount}: ${parts}`}
            max={BRAIN_LIMIT}
            segments={segments.map((segment) => ({
              key: segment.key,
              value: segment.bytes,
              className: segment.color,
            }))}
          />
          {segments.map((segment) => (
            <SettingsReadOnlyRow
              key={segment.key}
              entry={null}
              label={
                <span className="flex items-center gap-2">
                  <SettingsMeterSwatch className={segment.color} />
                  {t(segment.label)}
                </span>
              }
              description={t(segment.description)}
            >
              <span className="tabular-nums">{formatLocalizedDecimalByteSize(segment.bytes)}</span>
            </SettingsReadOnlyRow>
          ))}
        </SettingsActionGroup>
      </SettingsSectionLayout>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Meter row',
  component: PlanLimits,
  subcomponents: {
    SettingsStorageMeterRow,
    SettingsMeterRow,
    SettingsStackedMeterRow,
    SettingsMeterSwatch,
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'How much of a limit is used. A storage row shows the amount against the plan, turns red with an “over” badge past the limit, and drops the bar when there is no limit. A stacked meter splits one total into parts, each listed below it with its swatch.',
      },
    },
  },
  args: {
    files: { usedBytes: 1.24 * GB, limitBytes: 5 * GB },
    assets: { usedBytes: 4.6 * GB, limitBytes: 10 * GB },
  },
} satisfies Meta<typeof PlanLimits>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithinPlan: Story = {};

export const OverPlan: Story = {
  args: { assets: { usedBytes: 12.4 * GB, limitBytes: 10 * GB } },
};

export const NoLimit: Story = {
  args: {
    files: { usedBytes: 3.1 * GB, limitBytes: null },
    assets: { usedBytes: 18 * GB, limitBytes: null },
  },
};

export const StackedBrainCapacity: Story = {
  render: () => <BrainCapacity />,
};

export const Loading: Story = {
  render: () => (
    <div aria-busy="true" className="max-w-xl">
      <SettingsActionGroup>
        <SettingsMeterRowSkeleton />
        <SettingsMeterRowSkeleton />
      </SettingsActionGroup>
    </div>
  ),
};
