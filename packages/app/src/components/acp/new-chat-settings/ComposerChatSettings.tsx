import type { SessionConfigOption } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useState } from 'react';
import {
  ConfigOptionRows,
  flattenSelectValues,
  type SelectConfigOption,
  selectOptionHeaderText,
} from '@/components/acp/config-menu-items';
import {
  ComposerSettingsSummary,
  ComposerSettingsTrigger,
} from '@/components/ComposerSettingsTrigger';
import { AGENT_DEFAULT_VALUE, composerSettingsParts } from '@/components/composer-settings-parts';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { useAgentChatValues } from '@/lib/acp/agent-chat-values';
import { type AgentOffer, type OfferedOption, useAgentOffer } from '@/lib/acp/agent-offers';
import { meansAgentDefault, withoutAgentDefaults } from '@/lib/acp/config-value-hints';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';
import { formatUnitList } from '@/lib/tool-list-format';
import { ComposerChatSettingsItems } from './NewChatSettingsItems';
import { useNewChatSettings } from './use-new-chat-settings';

type MenuAttributes = Readonly<{ 'data-composer-portal'?: string }>;

export function ComposerChatSettings({
  agent,
  menuAttributes,
}: {
  agent: RegisteredAgent;
  menuAttributes?: MenuAttributes;
}): ReactNode {
  const offer = useAgentOffer(agent.id);
  if (offer === null) return null;
  return <ComposerChatSettingsMenu agent={agent} offer={offer} menuAttributes={menuAttributes} />;
}

const NOTHING_SAVED = 'ok:agent-default';

type BooleanChoice = 'on' | 'off';

function listedValue(
  option: OfferedOption,
  values: Readonly<Record<string, string | boolean>>,
): string | boolean | undefined {
  const value = values[option.id];
  if (option.type === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (typeof value !== 'string') return undefined;
  return flattenSelectValues(option).some((entry) => entry.id === value) ? value : undefined;
}

type SelectOffer = Extract<OfferedOption, { type: 'select' }>;

type SelectEntry = SelectConfigOption['options'][number];
type SelectValue = Extract<SelectEntry, { value: string }>;
type SelectGroup = Extract<SelectEntry, { group: string }>;

type GearLabels = {
  readonly defaultName: string;
  readonly agentEntryName: (name: string) => string;
};

function withDefaultChoice(
  agentId: string,
  option: Omit<SelectConfigOption, 'currentValue'>,
  currentValue: string | undefined,
  labels: GearLabels,
): SelectConfigOption {
  const entries: readonly SelectEntry[] = option.options;
  const defaultEntry: SelectValue = { value: NOTHING_SAVED, name: labels.defaultName };
  const listed = <Entry extends { value: string; name: string }>(
    choices: readonly Entry[],
  ): Entry[] =>
    choices
      .filter((entry) => !meansAgentDefault(agentId, option.id, entry.value))
      .map((entry) => ({ ...entry, name: labels.agentEntryName(entry.name) }));
  const values = listed(entries.filter((entry): entry is SelectValue => 'value' in entry));
  const groups = entries
    .filter((entry): entry is SelectGroup => 'group' in entry)
    .map((group) => ({ ...group, options: listed(group.options) }))
    .filter((group) => group.options.length > 0);
  return {
    ...option,
    currentValue: currentValue ?? NOTHING_SAVED,
    options:
      groups.length === 0
        ? [defaultEntry, ...values]
        : [{ group: NOTHING_SAVED, name: option.name, options: [defaultEntry] }, ...groups],
  };
}

function ComposerChatSettingsMenu({
  agent,
  offer,
  menuAttributes,
}: {
  agent: RegisteredAgent;
  offer: AgentOffer;
  menuAttributes?: MenuAttributes;
}): ReactNode {
  const { t, i18n } = useLingui();
  const agentName = agent.name;
  const settings = useNewChatSettings({ agent });
  const saved = settings.resolved;
  const lastChat = useAgentChatValues(agent.id);
  const nextChatValues = {
    ...withoutAgentDefaults(agent.id, lastChat.configOptions),
    ...saved.configOptions,
  };
  const defaultName = t`Default`;
  const labels: GearLabels = {
    defaultName,
    agentEntryName: (name) =>
      name.trim().toLocaleLowerCase() === defaultName.trim().toLocaleLowerCase()
        ? t`${name} (${agentName})`
        : name,
  };
  const offered = offer.configOptions;
  const savedOptions = offered.flatMap((option): SessionConfigOption[] => {
    const value = listedValue(option, saved.configOptions);
    if (option.type === 'boolean')
      return typeof value === 'boolean' ? [{ ...option, currentValue: value }] : [];
    return typeof value === 'string' ? [{ ...option, currentValue: value }] : [];
  });
  const [menuVisit, setMenuVisit] = useState(0);

  const rows = offered.map((option): SelectConfigOption => {
    const value = listedValue(option, nextChatValues);
    if (option.type === 'select')
      return withDefaultChoice(
        agent.id,
        option,
        typeof value === 'string' ? value : undefined,
        labels,
      );
    const choice: BooleanChoice | undefined =
      value === true ? 'on' : value === false ? 'off' : undefined;
    return withDefaultChoice(
      agent.id,
      {
        id: option.id,
        name: option.name,
        description: option.description,
        category: option.category,
        type: 'select',
        options: [
          { value: 'on', name: t`On` },
          { value: 'off', name: t`Off` },
        ],
      },
      choice,
      labels,
    );
  });
  const booleanIds = new Set(
    offered.filter((option) => option.type === 'boolean').map((option) => option.id),
  );
  const pickRow = (option: SessionConfigOption, value: string | boolean): void => {
    const picked = value === NOTHING_SAVED ? null : value;
    if (option.category === 'model' && typeof picked !== 'boolean')
      settings.setModel(option.id, picked);
    else if (picked === null) settings.clearOption(option.id);
    else if (booleanIds.has(option.id)) settings.setOption(option.id, picked === 'on');
    else settings.setOption(option.id, picked);
  };
  const agentModes = offered.some((option) => option.category === 'mode')
    ? undefined
    : offer.modes?.availableModes;
  const nextChatModeId = saved.mode ?? lastChat.mode;
  const shownMode = agentModes?.some((mode) => mode.id === nextChatModeId)
    ? nextChatModeId
    : undefined;
  const legacyModes =
    agentModes === undefined
      ? null
      : {
          currentId: shownMode ?? NOTHING_SAVED,
          values: [
            { id: NOTHING_SAVED, name: defaultName },
            ...agentModes.map((mode) => ({ ...mode, name: labels.agentEntryName(mode.name) })),
          ],
        };

  const shownValue = (option: SelectOffer): string => {
    const value = listedValue(option, nextChatValues);
    const current =
      typeof value === 'string'
        ? value
        : flattenSelectValues(option).find((entry) => entry.id === AGENT_DEFAULT_VALUE)?.id;
    return current === undefined
      ? defaultName
      : selectOptionHeaderText(agent.id, { ...option, currentValue: current });
  };
  const {
    primary: modelOption,
    effort: effortOption,
    fast: fastOption,
  } = composerSettingsParts(offered);
  const primaryText =
    modelOption !== undefined
      ? shownValue(modelOption)
      : legacyModes !== null
        ? (legacyModes.values.find((mode) => mode.id === legacyModes.currentId)?.name ??
          defaultName)
        : t`Settings`;
  const chosenEffort =
    effortOption === undefined ? undefined : listedValue(effortOption, nextChatValues);
  const effortText =
    effortOption !== undefined &&
    typeof chosenEffort === 'string' &&
    chosenEffort !== AGENT_DEFAULT_VALUE
      ? selectOptionHeaderText(agent.id, { ...effortOption, currentValue: chosenEffort })
      : null;
  const fastOn = fastOption !== undefined && nextChatValues[fastOption.id] === true;
  const summary = formatUnitList(
    [primaryText, fastOn ? t`Fast` : null, effortText].filter(
      (part): part is string => part !== null,
    ),
    i18n.locale,
  );

  return (
    <DropdownMenu onOpenChange={(open) => open && setMenuVisit((visit) => visit + 1)}>
      <DropdownMenuTrigger
        render={
          <ComposerSettingsTrigger
            label={t`New ${agentName} chat settings — ${summary}`}
            testId="create-chat-settings"
            className="min-w-0 max-w-sm shrink gap-1.5"
          />
        }
      >
        <ComposerSettingsSummary
          primary={primaryText}
          fast={fastOn}
          effort={effortText}
          testIdPrefix="create-chat-settings"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60"
        data-testid="create-chat-settings-menu"
        {...menuAttributes}
      >
        <ComposerChatSettingsItems
          key={`${agent.source}:${agent.id}:${menuVisit}`}
          info={{ agent, configOptions: savedOptions, modes: offer.modes }}
          settings={settings}
        >
          <ConfigOptionRows
            agentId={agent.id}
            options={rows}
            legacyModes={legacyModes}
            onSelectOption={pickRow}
            onSelectMode={(value) =>
              value === NOTHING_SAVED ? settings.clearMode() : settings.setMode(value)
            }
            disabled={!settings.canChange}
          />
        </ComposerChatSettingsItems>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
