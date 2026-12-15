import { PICKER_LOCALES, type SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { saveFollowFilePref, useFollowFilePref } from '@/components/acp/follow-file';
import { ModeCardArt, ModeCardCaption } from '@/components/mode-card-art';
import { ColorThemesDisclosure } from '@/components/settings/ColorThemesDisclosure';
import { THEME_MODE_OPTIONS } from '@/components/theme-mode-options';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Switch } from '@/components/ui/base-switch';
import { Skeleton } from '@/components/ui/skeleton';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { recordLanguagePick } from '@/lib/language-telemetry';
import { toast } from '@/lib/toast';
import { useModeCards } from '@/lib/use-mode-cards';
import {
  SettingSelectRow,
  SettingSwitchRow,
  SettingUnanswered,
  settingFieldPick,
  useSettingNote,
} from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsSearchedText,
} from '@/settings/kit/settings-action-row';
import { type SettingsChoice, SettingsChoiceFieldBody } from '@/settings/kit/settings-choice-field';
import { SettingsRowControl, SettingsRowDescription } from '@/settings/kit/settings-row';
import { SettingsRowNote } from '@/settings/kit/settings-row-note';
import { settingRowWrite, useSavedCheck } from '@/settings/kit/settings-row-write';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { usePersonalConnection } from '@/settings/root/personal-connection';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import {
  SettingsSearchLoading,
  SettingsSearchOmitted,
  SettingsSearchRow,
  useSettingsEntryText,
} from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import {
  canChangeColorThemes,
  PersonalSettingsOfflineEditingNotice,
} from './personal-settings-offline-editing-notice';

export interface AccountPreferencesSectionProps {
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

type PersonalPagePlace = Pick<AccountPreferencesSectionProps, 'location' | 'open'>;

export function AccountPreferencesPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <div className="flex flex-col gap-6">
          <Skeleton className="h-6 w-40" />
          <div className="grid grid-cols-3 gap-3">
            <Skeleton className="h-32" />
            <Skeleton className="h-32" />
            <Skeleton className="h-32" />
          </div>
        </div>
        {[['language'], ['word-wrap', 'preview-tabs']].map((rows) => (
          <div key={rows[0]} className="flex flex-col gap-4">
            <Skeleton className="h-5 w-32" />
            <SettingsActionGroup>
              {rows.map((row) => (
                <SettingsActionRowSkeleton key={row} value="short" />
              ))}
            </SettingsActionGroup>
          </div>
        ))}
      </div>
    </SettingsSearchLoading>
  );
}

export function AccountPreferencesSection({
  location,
  open,
  unavailable,
}: AccountPreferencesSectionProps) {
  const { t, i18n } = useLingui();
  const connection = usePersonalConnection();
  const settings = useSettingsRead([
    'appearance.theme',
    'appearance.colorThemeLight',
    'appearance.colorThemeDark',
    'appearance.language',
    'editor.wordWrap',
    'editor.previewTabs',
  ]);
  if (settings.failed) return unavailable({ retry: settings.retry });
  if (!settings.ready) return <AccountPreferencesPlaceholder />;
  const unreachableSince =
    connection.cloudUnreachable === undefined
      ? undefined
      : new Intl.DateTimeFormat(i18n.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
          new Date(connection.cloudUnreachable.readAt),
        );
  const line =
    connection.person === 'device' ||
    connection.person === undefined ? null : connection.cloudUnreachable === undefined ? (
      <p className="mb-6 text-sm text-muted-foreground">
        <Trans>Follows your account.</Trans>
      </p>
    ) : (
      <p className="mb-6 text-sm text-muted-foreground">
        {t`Using saved settings. Can't reach your account since ${unreachableSince}.`}{' '}
        <PersonalSettingsOfflineEditingNotice />
      </p>
    );
  return (
    <div>
      <SettingsSearchOmitted>
        <div role="status">
          <UnreadableSettingsNotice unreadable={settings.unreadable} />
          {line}
        </div>
      </SettingsSearchOmitted>
      <SettingsSectionStack>
        <PersonalThemeSettings location={location} open={open} />
        <PersonalLanguageSettings location={location} open={open} />
        <PersonalEditorSettings location={location} open={open} />
      </SettingsSectionStack>
    </div>
  );
}

function languageEndonym(locale: SupportedLocale): string {
  return new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale;
}

function useColorThemeSlot(
  name: 'appearance.colorThemeLight' | 'appearance.colorThemeDark',
  label: string,
  place: PersonalPagePlace,
) {
  const handle = useSetting(name, { setting: label, ...place });
  const note = useSettingNote(name, handle.entry, label, () => handle.reset());
  return { canChange: handle.canChange, note };
}

function PersonalThemeSettings({ location, open }: PersonalPagePlace) {
  const { t } = useLingui();
  const theme = useSetting('appearance.theme', { setting: t`Theme`, location, open });
  const light = useColorThemeSlot('appearance.colorThemeLight', t`Light`, { location, open });
  const dark = useColorThemeSlot('appearance.colorThemeDark', t`Dark`, { location, open });
  const editablePalettes = canChangeColorThemes(light.canChange, dark.canChange);
  const write = useSavedCheck(settingRowWrite(theme));
  const note = useSettingNote('appearance.theme', theme.entry, t`Theme`, () =>
    write.commit({ kind: 'reset' }),
  );
  const slots = { light, dark };
  const modeCards = useModeCards();
  const choices: readonly SettingsChoice[] = THEME_MODE_OPTIONS.map(({ value, label, Icon }) => {
    const card = modeCards[value];
    return {
      value,
      label: t(label),
      icon: <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />,
      preview: <ModeCardArt art={card.art} />,
      caption: <ModeCardCaption caption={card.caption} notices={card.notices} />,
      description: card.description,
      note: editablePalettes && value !== 'system' ? slots[value].note : undefined,
    };
  });
  if (theme.answeredEntry === undefined) return <SettingUnanswered handle={theme} />;
  return (
    <SettingsSectionForm
      entry="appearance.themes"
      hideTitle
      values={{ theme: theme.value }}
      location={location}
      open={open}
    >
      <SettingsSearchRow entry="appearance.theme">
        <SettingsChoiceFieldBody
          name="theme"
          entry="appearance.theme"
          choices={choices}
          presentation="cards"
          note={note}
          write={write}
          viewOnly={!theme.canChange}
          intent={(value): SettingChange<'appearance.theme'> => ({
            kind: 'set',
            value: value as SettingValue<'appearance.theme'>,
          })}
        />
        {editablePalettes ? null : (
          <dl className="mt-3 flex flex-col gap-1 text-sm text-muted-foreground">
            {(['light', 'dark'] as const).map((mode) => (
              <div key={mode} className="flex gap-2">
                <dt>{mode === 'light' ? t`Light` : t`Dark`}</dt>
                <dd>
                  {modeCards[mode].caption}
                  {slots[mode].note !== undefined && (
                    <div>
                      <SettingsRowNote>{slots[mode].note}</SettingsRowNote>
                    </div>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </SettingsSearchRow>
      {editablePalettes ? (
        <SettingsSearchRow entry="appearance.colorThemes">
          <ColorThemesDisclosure />
        </SettingsSearchRow>
      ) : null}
    </SettingsSectionForm>
  );
}

function LanguageSetConfirmation({ picked }: { readonly picked: string }) {
  const { t } = useLingui();
  const label = t`Language`;
  const locale = PICKER_LOCALES.find((candidate) => candidate === picked);
  const choice = locale === undefined ? t`System` : languageEndonym(locale);
  return t`${label} set to ${choice}`;
}

function PersonalLanguageSettings({ location, open }: PersonalPagePlace) {
  const { t } = useLingui();
  const language = useSetting('appearance.language');
  if (
    language.answeredEntry === undefined &&
    (language.unrecognized === undefined || !language.canChange)
  )
    return <SettingUnanswered handle={language} />;
  return (
    <SettingsSectionForm
      entry="appearance.languageSection"
      values={{ language: settingFieldPick(language, language.value) }}
      location={location}
      open={open}
    >
      <SettingsActionGroup>
        <SettingSelectRow
          setting="appearance.language"
          name="language"
          entry="appearance.language"
          options={[
            { value: 'system', label: t`System` },
            ...PICKER_LOCALES.map((locale) => ({
              value: locale,
              label: languageEndonym(locale),
              lang: locale,
            })),
          ]}
          intent={(value) => ({ kind: 'set', value: value as SettingValue<'appearance.language'> })}
          onPick={recordLanguagePick}
          confirmation={(picked) => <LanguageSetConfirmation picked={picked} />}
        />
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}

function PersonalEditorSettings({ location, open }: PersonalPagePlace) {
  const wordWrap = useSetting('editor.wordWrap');
  const previewTabs = useSetting('editor.previewTabs');
  if (wordWrap.answeredEntry === undefined && previewTabs.answeredEntry === undefined)
    return <SettingUnanswered handle={wordWrap} />;
  return (
    <SettingsSectionForm
      entry="appearance.editor"
      values={{ wordWrap: wordWrap.value, previewTabs: previewTabs.value }}
      location={location}
      open={open}
    >
      <SettingsActionGroup>
        <SettingSwitchRow setting="editor.wordWrap" name="wordWrap" entry="appearance.wordWrap" />
        <SettingSwitchRow
          setting="editor.previewTabs"
          name="previewTabs"
          entry="appearance.previewTabs"
        />
        <FollowAgentEditsRow />
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}

function FollowAgentEditsRow() {
  const { t } = useLingui();
  const following = useFollowFilePref();
  const label = useSettingsEntryText('appearance.followAgent').label;
  const follow = (next: boolean) => {
    saveFollowFilePref(next);
    toast.show({ title: next ? t`${label} turned on` : t`${label} turned off`, tone: 'success' });
  };
  return (
    <SettingsSearchRow entry="appearance.followAgent">
      <Field>
        <SettingsActionRow
          entry="appearance.followAgent"
          action={
            <SettingsRowControl status="idle">
              <Switch checked={following} onCheckedChange={follow} />
            </SettingsRowControl>
          }
        >
          <FieldLabel>
            <SettingsSearchedText>{label}</SettingsSearchedText>
          </FieldLabel>
          <SettingsRowDescription>
            {isDesktopPage()
              ? t`Follow agents to their edits, on this device`
              : t`Follow agents to their edits, in this browser only`}
          </SettingsRowDescription>
        </SettingsActionRow>
      </Field>
    </SettingsSearchRow>
  );
}
