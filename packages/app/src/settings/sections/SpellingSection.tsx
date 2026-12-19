import { classifySettingSource } from '@inkeep/openknowledge-core/settings';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { useId } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { Button } from '@/components/ui/base-button';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { SettingSwitchRow, SettingUnanswered, useSettingNote } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsSearchedText,
  SettingsViewOnlyRow,
} from '@/settings/kit/settings-action-row';
import { SettingsRowControl, viewOnlyStatus } from '@/settings/kit/settings-row';
import { SettingsFieldNote } from '@/settings/kit/settings-row-note';
import { settingRowWrite, useSavedCheck } from '@/settings/kit/settings-row-write';
import { SettingsSectionForm, useSettingsSection } from '@/settings/kit/settings-section';
import { SettingsViewOnlySwitch } from '@/settings/kit/settings-view-only-focus';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useSetting, useSettingsRead, useSettingValue } from '@/settings/root/use-setting';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import { offersSpellingLanguages } from './spelling-languages';

function ResetSpellingButton({
  label,
  disabled,
  reset,
}: {
  readonly label: string;
  readonly disabled: boolean;
  readonly reset: () => void;
}) {
  const { t } = useLingui();
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button variant="ghost" size="icon-sm" disabled={disabled} focusableWhenDisabled />}
        disabled={disabled}
        onClick={reset}
        aria-label={t`Reset ${label} to default`}
      >
        <RotateCcw aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{t`Reset to default`}</TooltipContent>
    </Tooltip>
  );
}

function languageLabels(codes: readonly string[], locale: string): Map<string, string> {
  const labels = new Map(codes.map((code) => [code, code]));
  let displayNames: Intl.DisplayNames;
  try {
    displayNames = new Intl.DisplayNames([locale || 'en'], { type: 'language' });
  } catch (error) {
    console.warn('[SpellcheckLanguagesRow] Creating language labels failed', { locale, error });
    return labels;
  }
  for (const code of labels.keys()) {
    try {
      labels.set(code, displayNames.of(code) ?? code);
    } catch (error) {
      console.warn('[SpellcheckLanguagesRow] Naming a spelling language failed', {
        locale,
        code,
        error,
      });
    }
  }
  return labels;
}

function SpellcheckLanguagesRow({
  spellcheck,
}: {
  readonly spellcheck: OkDesktopBridge['spellcheck'];
}) {
  const { t, i18n } = useLingui();
  const label = useSettingsEntryText('spelling.languages').label;
  const labelId = useId();
  const descriptionId = useId();
  const noteId = useId();
  const chipsRef = useComboboxAnchor();
  const { data, status } = useQuery({
    queryKey: [DEVICE_ROOT, 'spelling-languages'],
    queryFn: () => spellcheck.languages(),
    meta: { diagnostic: 'spelling-languages' },
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    retry: false,
  });

  const section = useSettingsSection();
  const handle = useSetting('spelling.languages', {
    setting: label,
    location: section.location,
    open: section.open,
  });
  const write = useSavedCheck(settingRowWrite(handle));
  const reset = () => write.commit({ kind: 'reset' });
  const note = useSettingNote('spelling.languages', handle.entry, label, reset);
  const languages = data?.ok ? data.state : null;
  const selected = handle.value.length > 0 ? handle.value : (languages?.defaults ?? []);
  const labels = languageLabels(
    languages === null ? [] : [...languages.available, ...selected],
    i18n.locale,
  );
  const languageLabel = (code: string) => labels.get(code) ?? code;

  if (!handle.answeredEntry) return <SettingUnanswered handle={handle} />;
  const description =
    status === 'pending' ? (
      t`Reading the current languages…`
    ) : status === 'error' || data?.ok === false ? (
      t`Couldn't read the spelling languages.`
    ) : languages?.available.length === 0 ? (
      t`No spelling languages are available.`
    ) : (
      <>
        <Trans>New languages may need an internet connection and time to become available.</Trans>{' '}
        <Trans>Existing underlines may not update immediately.</Trans>
      </>
    );
  const editable = (
    <Field data-testid="settings-spellcheck-languages-row" aria-busy={status === 'pending'}>
      <SettingsActionRow
        entry="spelling.languages"
        action={
          <SettingsRowControl status={write.status}>
            {languages === null || languages.available.length === 0 ? null : (
              <>
                <ResetSpellingButton
                  label={label}
                  disabled={write.saving || classifySettingSource(handle.source) === 'default'}
                  reset={reset}
                />
                <Combobox
                  multiple
                  items={languages.available}
                  value={[...selected]}
                  readOnly={write.saving}
                  itemToStringLabel={(code) => `${languageLabel(code)} ${code}`}
                  onValueChange={(selection, details) => {
                    if (write.saving || selection.length === 0) {
                      details.cancel();
                      return;
                    }
                    write.commit({ kind: 'set', value: selection });
                  }}
                >
                  <ComboboxChips
                    ref={chipsRef}
                    aria-labelledby={labelId}
                    className="w-56 min-w-0 max-w-full"
                    data-testid="settings-spellcheck-languages-trigger"
                  >
                    <ComboboxValue>
                      {selected.map((code) => (
                        <ComboboxChip
                          key={code}
                          className="min-w-0 max-w-full"
                          showRemove={selected.length > 1}
                          removeLabel={t`Remove ${languageLabel(code)}`}
                        >
                          <span className="truncate">{languageLabel(code)}</span>
                        </ComboboxChip>
                      ))}
                    </ComboboxValue>
                    <ComboboxChipsInput
                      aria-describedby={
                        note === undefined ? descriptionId : `${descriptionId} ${noteId}`
                      }
                      aria-labelledby={labelId}
                      placeholder={
                        selected.length > 0 ? t`Search languages` : t`Select spelling languages`
                      }
                    />
                  </ComboboxChips>
                  <ComboboxContent
                    anchor={chipsRef}
                    align="start"
                    aria-labelledby={labelId}
                    className="w-(--anchor-width) min-w-0 max-w-(--available-width)"
                  >
                    <ComboboxEmpty>{t`No languages match.`}</ComboboxEmpty>
                    <ComboboxList data-testid="settings-spellcheck-languages-list">
                      {(code: string) => (
                        <ComboboxItem
                          key={code}
                          value={code}
                          disabled={
                            write.saving || (selected.length === 1 && selected.includes(code))
                          }
                          data-testid={`settings-spellcheck-language-item-${code}`}
                        >
                          <span className="min-w-0 flex-1 truncate">{languageLabel(code)}</span>
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">
                            {code}
                          </span>
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
              </>
            )}
          </SettingsRowControl>
        }
      >
        <FieldLabel id={labelId}>
          <SettingsSearchedText>{label}</SettingsSearchedText>
        </FieldLabel>
        <p id={descriptionId} className="text-sm leading-snug text-muted-foreground">
          {description}
        </p>
        <SettingsFieldNote id={noteId}>{note}</SettingsFieldNote>
      </SettingsActionRow>
    </Field>
  );
  return (
    <SettingsViewOnlySwitch
      viewOnly={!handle.canChange}
      view={
        <SettingsViewOnlyRow
          entry="spelling.languages"
          value={languages?.available.length ? selected.map(languageLabel).join(', ') : description}
          note={note}
          status={viewOnlyStatus(write.status)}
        />
      }
      editable={editable}
    />
  );
}

export function SpellingSection({ open }: { readonly open: () => void }) {
  const { t } = useLingui();
  const settings = useSettingsRead(['spelling.checkWhileTyping', 'spelling.languages']);
  const enabled = useSettingValue('spelling.checkWhileTyping');
  const bridge = window.okDesktop;
  if (settings.failed)
    return (
      <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={settings.retry} />
    );
  if (!settings.ready)
    return (
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton value="short" />
        </SettingsActionGroup>
      </div>
    );
  return (
    <SettingsSectionForm
      entry="spelling.section"
      hideTitle
      location={t`Spelling`}
      open={open}
      values={{ enabled }}
    >
      <UnreadableSettingsNotice unreadable={settings.unreadable} />
      <SettingsActionGroup>
        <SettingSwitchRow
          setting="spelling.checkWhileTyping"
          name="enabled"
          entry="spelling.checkWhileTyping"
        />
        {bridge && offersSpellingLanguages(bridge.platform) && (
          <SettingsSearchRow entry="spelling.languages">
            <SpellcheckLanguagesRow spellcheck={bridge.spellcheck} />
          </SettingsSearchRow>
        )}
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}
