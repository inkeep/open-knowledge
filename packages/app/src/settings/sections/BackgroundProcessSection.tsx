import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type StartAtLogin,
  type StartAtLoginChoice,
  StartAtLoginChoiceSchema,
} from '@inkeep/openknowledge-core/local-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useId, useRef, useState } from 'react';
import { useWatch } from 'react-hook-form';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { LiveAnnouncement, useAnnouncement } from '@/components/LiveAnnouncement';
import { Button } from '@/components/ui/base-button';
import { Field, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import {
  openLoginItemsSettings,
  type StartAtLoginRead,
  type StartAtLoginRefusal,
  useBackgroundHostIconPlaceRead,
  useBackgroundHostStatusRead,
  useChangeStartAtLogin,
  useStartAtLogin,
  useStartAtLoginComputer,
} from '@/lib/background-host-status';
import { okProductName } from '@/lib/channel-cli-copy';
import type { ThisComputerClients } from '@/lib/data/clients/clients';
import { createSettingsWriteNotice } from '@/lib/data/settings-write-notice';
import { SettingSwitchRow } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsSearchedText,
} from '@/settings/kit/settings-action-row';
import { SettingsRowControl } from '@/settings/kit/settings-row';
import { SettingsFieldNote } from '@/settings/kit/settings-row-note';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useDesktopOperationWrite } from '@/settings/kit/use-desktop-operation-write';
import { useSettingsRead, useSettingValue } from '@/settings/root/use-setting';
import {
  SettingsSearchFailure,
  SettingsSearchLoading,
  SettingsSearchOmitted,
  SettingsSearchRow,
  useSettingsEntryText,
} from '@/settings/search/settings-search';
import { backgroundIconEntry } from '@/settings/sections/background-icon-entry';
import { HostState } from '@/settings/sections/HostState';

type IconPlace = BackgroundHostIconPlace | null;

function offeredChoices(place: IconPlace, iconOn: boolean): readonly StartAtLoginChoice[] {
  return (place === 'menu-bar' || place === 'tray') && iconOn
    ? ['off', 'background', 'app']
    : ['off', 'app'];
}

function shownChoice(
  answer: StartAtLogin,
  place: IconPlace,
  choices: readonly StartAtLoginChoice[],
): StartAtLoginChoice | null {
  const choice = StartAtLoginChoiceSchema.safeParse(answer.chosen);
  if (!choice.success) return null;
  if (answer.system === 'needs_approval') return 'off';
  if (answer.system === 'not_registered') return 'off';
  if (answer.chosen === 'background' && !choices.includes('background'))
    return place === 'none' ? 'app' : 'off';
  return choice.data;
}

function useChoiceLabel(place: IconPlace): (choice: StartAtLoginChoice) => string {
  const { t } = useLingui();
  return (choice) => {
    switch (choice) {
      case 'off':
        return t`Off`;
      case 'background':
        return place === 'menu-bar' ? t`Menu bar only` : t`System tray only`;
      case 'app':
        return t`Open the app`;
    }
  };
}

type StartAtLoginNotDone = StartAtLoginRefusal | 'unconfirmed';

function StartAtLoginRow({
  computer,
  answer,
  place,
  iconOn,
  open,
  focusSection,
}: {
  readonly computer: ThisComputerClients;
  readonly answer: StartAtLogin | null;
  readonly place: IconPlace;
  readonly iconOn: boolean;
  readonly open: () => void;
  readonly focusSection: () => void;
}) {
  const { t } = useLingui();
  const labelId = useId();
  const entry = 'background.startAtLogin';
  const { label } = useSettingsEntryText(entry);
  const change = useChangeStartAtLogin(computer);
  const choiceLabel = useChoiceLabel(place);
  const [notice] = useState(() =>
    createSettingsWriteNotice({
      failureId: `ok-settings-write:${entry}`,
      savedId: `ok-settings-saved:${entry}`,
    }),
  );
  const noticePlace = { setting: label, location: t`Startup and background`, open };
  const write = useDesktopOperationWrite<StartAtLoginChoice, StartAtLoginNotDone>(
    async (chosen) => {
      const outcome = await change(chosen);
      switch (outcome.kind) {
        case 'changed': {
          if (!outcome.held) {
            const choice = choiceLabel(chosen);
            notice.saved({
              place: noticePlace,
              confirmation: t`${label} set to ${choice}`,
              controlShown: true,
            });
          }
          return { kind: 'succeeded' };
        }
        case 'refused':
          return { kind: 'refused', reason: outcome.reason };
        case 'unconfirmed':
          return { kind: 'refused', reason: 'unconfirmed' };
      }
    },
    (reason) => {
      switch (reason) {
        case 'icon_off':
          return t`Couldn't change Start at login while the icon is off. Turn on the icon first.`;
        case 'system_refused':
          return t`Couldn't change Start at login. This device didn't allow it. Try again.`;
        case 'unconfirmed':
          return t`Couldn't confirm the change to Start at login. Try again.`;
      }
    },
  );
  const choices = offeredChoices(place, iconOn);
  const shown = answer === null ? null : shownChoice(answer, place, choices);
  const held = answer?.system === 'needs_approval';
  const turnedOff =
    shown !== null && answer?.system === 'not_registered' && answer.chosen !== 'off';
  const productName = okProductName();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const controlHasFocus = (control: HTMLButtonElement) =>
    document.activeElement === control || list.current?.contains(document.activeElement) === true;
  return (
    <SettingsSearchRow entry={entry}>
      <Field role="group" aria-labelledby={labelId}>
        <SettingsActionRow
          entry={entry}
          action={
            <SettingsRowControl status={write.status}>
              {shown === null ? (
                <span className="text-sm text-muted-foreground">
                  <Trans>Unknown</Trans>
                </span>
              ) : (
                <Select<StartAtLoginChoice>
                  value={shown}
                  disabled={held}
                  readOnly={write.saving}
                  onValueChange={(next, details) => {
                    if (next === null || next === shown || details.reason !== 'item-press') return;
                    write.commit(next);
                  }}
                >
                  <SelectTrigger
                    ref={(element) => {
                      trigger.current = element;
                      if (!element) return;
                      return () => {
                        trigger.current = null;
                        if (!controlHasFocus(element)) return;
                        queueMicrotask(() => {
                          if (!element.isConnected) focusSection();
                        });
                      };
                    }}
                    className="w-fit max-w-full min-w-48"
                  >
                    <SelectValue>{choiceLabel(shown)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent ref={list}>
                    {choices.map((choice) => (
                      <SelectItem key={choice} value={choice}>
                        {choiceLabel(choice)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </SettingsRowControl>
          }
        >
          <FieldLabel id={labelId} nativeLabel={false} render={<span />}>
            <SettingsSearchedText>{label}</SettingsSearchedText>
          </FieldLabel>
          {held ? (
            <>
              <SettingsFieldNote>{t`Needs approval in System Settings`}</SettingsFieldNote>
              <Button
                variant="outline-mono"
                size="sm"
                className="mt-1.5 w-fit"
                ref={(button) => {
                  if (!button) return;
                  queueMicrotask(() => {
                    if (trigger.current !== null && controlHasFocus(trigger.current))
                      button.focus();
                  });
                  return () => {
                    if (document.activeElement !== button) return;
                    queueMicrotask(() =>
                      trigger.current === null ? focusSection() : trigger.current.focus(),
                    );
                  };
                }}
                onClick={() => void openLoginItemsSettings()}
              >
                <Trans>Open System Settings</Trans>
              </Button>
            </>
          ) : turnedOff ? (
            <SettingsFieldNote>
              {t`This device turned off Start at login for ${productName}. Choose an option to turn it back on.`}
            </SettingsFieldNote>
          ) : null}
        </SettingsActionRow>
      </Field>
    </SettingsSearchRow>
  );
}

function StartAtLoginRowBesideIcon(row: {
  readonly computer: ThisComputerClients;
  readonly answer: StartAtLogin | null;
  readonly place: IconPlace;
  readonly open: () => void;
  readonly focusSection: () => void;
}) {
  const iconOn = useWatch<{ showIcon: boolean }>({ name: 'showIcon' });
  return <StartAtLoginRow {...row} iconOn={iconOn} />;
}

function MenuBarHint() {
  const { t } = useLingui();
  const showIcon = useWatch<{ showIcon: boolean }>({ name: 'showIcon' });
  return showIcon ? (
    <span className="block">{t`If hidden on macOS 26+, check System Settings > Menu Bar`}</span>
  ) : null;
}

function LoadingRows() {
  return (
    <SettingsSearchLoading>
      <LoadingSkeleton />
    </SettingsSearchLoading>
  );
}

function LoadingSkeleton() {
  return (
    <div aria-busy="true">
      <span className="sr-only">
        <Trans>Loading</Trans>
      </span>
      <SettingsActionGroup>
        <SettingsActionRowSkeleton value="short" />
        <SettingsActionRowSkeleton value="short" />
      </SettingsActionGroup>
    </div>
  );
}

function IconSettingsForm({ open, children }: { open: () => void; children: ReactNode }) {
  const { t } = useLingui();
  const showIcon = useSettingValue('background.showIcon');
  return (
    <SettingsSectionForm
      entry="background.section"
      hideTitle
      location={t`Startup and background`}
      open={open}
      values={{ showIcon }}
    >
      {children}
    </SettingsSectionForm>
  );
}

interface StartAtLoginShown {
  readonly computer: ThisComputerClients;
  readonly read: StartAtLoginRead;
}

interface RunningSettingsProps {
  readonly open: () => void;
  readonly focusSection: () => void;
}

function RunningSettings(props: RunningSettingsProps) {
  const computer = useStartAtLoginComputer();
  if (computer === undefined) return <LoadingRows />;
  return computer === null ? (
    <SettingsRows {...props} startAtLogin={null} />
  ) : (
    <SettingsWithStartAtLogin {...props} computer={computer} />
  );
}

function SettingsWithStartAtLogin({
  computer,
  ...props
}: RunningSettingsProps & {
  readonly computer: ThisComputerClients;
}) {
  const read = useStartAtLogin(computer);
  return <SettingsRows {...props} startAtLogin={{ computer, read }} />;
}

function SettingsRows({
  open,
  focusSection,
  startAtLogin,
}: RunningSettingsProps & {
  readonly startAtLogin: StartAtLoginShown | null;
}) {
  const { t } = useLingui();
  const iconPlace = useBackgroundHostIconPlaceRead();
  const showIconRow = iconPlace != null;
  const device = useSettingsRead(showIconRow ? ['background.showIcon'] : []);
  if (device.failed)
    return (
      <ShellLoadError
        message={t`This section couldn't be loaded.`}
        onRetry={device.retry}
        onFocusedRetryLeave={focusSection}
        worksOffline
      />
    );
  if (
    (startAtLogin !== null && !startAtLogin.read.loaded) ||
    iconPlace === undefined ||
    (showIconRow && !device.ready)
  )
    return <LoadingRows />;
  const read = startAtLogin?.read.answer;
  const answer =
    iconPlace !== null &&
    (read?.system === 'registered' ||
      read?.system === 'not_registered' ||
      read?.system === 'needs_approval')
      ? read
      : null;
  const unknown = startAtLogin !== null && answer === null;
  const rows = (
    <>
      <UnreadableSettingsNotice unreadable={device.unreadable} />
      {startAtLogin !== null || showIconRow ? (
        <SettingsActionGroup>
          {showIconRow ? (
            <SettingSwitchRow
              setting="background.showIcon"
              name="showIcon"
              entry={backgroundIconEntry(iconPlace)}
              description={
                <>
                  <SettingsSearchedText>{t`Keeps folders syncing after you close the app`}</SettingsSearchedText>
                  {iconPlace === 'menu-bar' && <MenuBarHint />}
                </>
              }
            />
          ) : null}
          {startAtLogin === null ? null : showIconRow ? (
            <StartAtLoginRowBesideIcon
              computer={startAtLogin.computer}
              answer={answer}
              place={iconPlace}
              open={open}
              focusSection={focusSection}
            />
          ) : (
            <StartAtLoginRow
              computer={startAtLogin.computer}
              answer={answer}
              place={iconPlace}
              iconOn={false}
              open={open}
              focusSection={focusSection}
            />
          )}
        </SettingsActionGroup>
      ) : null}
      {unknown && (
        <p className="text-sm text-muted-foreground">
          <SettingsSearchFailure />
          <Trans>OpenKnowledge could not read these settings. Try again in a moment.</Trans>
        </p>
      )}
    </>
  );
  return showIconRow ? <IconSettingsForm open={open}>{rows}</IconSettingsForm> : rows;
}

export function BackgroundProcessSection({ open }: { readonly open: () => void }) {
  const { t } = useLingui();
  const { status, answered } = useBackgroundHostStatusRead();
  const section = useRef<HTMLFieldSetElement>(null);
  const [announcement, announce] = useAnnouncement();
  const [previousStatus, setPreviousStatus] = useState(status);
  if (status !== previousStatus) {
    setPreviousStatus(status);
    if (status === 'running' && previousStatus !== null) {
      announce(t`Folder sync and AI tools are running`);
    }
  }
  return (
    <fieldset
      aria-label={t`Startup and background`}
      ref={section}
      tabIndex={-1}
      className="min-w-0 rounded-lg focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <LiveAnnouncement announcement={announcement} slot="background-process-announcement" />
      <div
        key={status}
        ref={(body) => {
          if (!body) return;
          return () => {
            if (body.contains(document.activeElement)) section.current?.focus();
          };
        }}
      >
        {status === 'running' ? (
          <RunningSettings open={open} focusSection={() => section.current?.focus()} />
        ) : status === null ? (
          answered ? (
            <SettingsSearchOmitted>
              <LoadingSkeleton />
            </SettingsSearchOmitted>
          ) : (
            <LoadingRows />
          )
        ) : (
          <SettingsSearchOmitted>
            <HostState status={status} announce={announce} />
          </SettingsSearchOmitted>
        )}
      </div>
    </fieldset>
  );
}
