import {
  BASE16_SLOT_ROLES,
  type Base16Scheme,
  type Base16Slot,
  base16ToYaml,
  parseBase16Scheme,
} from '@inkeep/openknowledge-core/theme/base16';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import { type ClipboardEvent, type Ref, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Field, FieldError, FieldLabel } from '@/components/ui/base-field';
import { TextLink } from '@/components/ui/text-link';
import { Textarea } from '@/components/ui/textarea';
import {
  base16ToTokens,
  DEFAULT_CUSTOM_SCHEME,
  isHexColor,
  resolveColorThemeSelection,
  resolveModePreference,
} from '@/lib/color-themes';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useSavedThemes } from '@/lib/saved-themes-client';
import { applyColorThemeToDom } from '@/lib/use-apply-config-color-theme';
import { cn } from '@/lib/utils';
import { useSetting, useSettingValue } from '@/settings/root/use-setting';
import { describeParseError } from './base16-parse-error';
import { ColorWorkbench } from './ColorWorkbench';
import { ThemePreviewCanvas } from './ThemePreviewCanvas';

const SCHEMES_URL = 'https://github.com/tinted-theming/schemes';
const PASTE_BOX_ID = 'custom-theme-import';
const YAML_BOX_ID = 'custom-theme-yaml';

function focusEditToggle(done: HTMLElement, themeId: string): void {
  for (const toggle of done.ownerDocument.querySelectorAll<HTMLElement>(
    '[data-theme-edit-toggle]',
  )) {
    if (toggle.dataset.themeEditToggle === themeId) toggle.focus();
  }
}

export function CustomThemeEditor({ headingRef }: { headingRef?: Ref<HTMLHeadingElement> }) {
  const { themes, editingThemeId } = useSavedThemes();
  const committed = themes.find((theme) => theme.id === editingThemeId)?.scheme;
  if (editingThemeId === null || committed === undefined) return null;
  return (
    <SavedThemeEditorBody
      editingThemeId={editingThemeId}
      committed={committed}
      headingRef={headingRef}
    />
  );
}

function SavedThemeEditorBody({
  editingThemeId,
  committed,
  headingRef,
}: {
  editingThemeId: string;
  committed: Base16Scheme;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const { t } = useLingui();
  const {
    themes,
    refresh: refreshSavedThemes,
    updateTheme,
    themeIncarnations,
    selectThemeToEdit,
  } = useSavedThemes();
  const { setTheme, systemTheme } = useTheme();
  const colorThemeLight = useSettingValue('appearance.colorThemeLight');
  const colorThemeDark = useSettingValue('appearance.colorThemeDark');
  const modePreference = useSetting('appearance.theme').entry?.value;
  const themeIncarnation = themeIncarnations[editingThemeId] ?? 0;
  const editorStateKey = `${editingThemeId}:${themeIncarnation}`;
  const selection = resolveColorThemeSelection({ colorThemeLight, colorThemeDark }, themes);
  const slotMode = resolveModePreference(modePreference, systemTheme === 'dark');
  const isActive = selection[slotMode] === editingThemeId;
  const applicationStateRef = useRef({
    editorStateKey,
    selection,
    modePreference,
    slotMode,
    themes,
    committed,
  });
  useLayoutEffect(() => {
    applicationStateRef.current = {
      editorStateKey,
      selection,
      modePreference,
      slotMode,
      themes,
      committed,
    };
  });

  const [scheme, setScheme] = useState<Base16Scheme>(committed);
  const draftsRef = useRef<Record<string, Base16Scheme>>({});
  const themeIncarnationsRef = useRef(themeIncarnations);
  useLayoutEffect(() => {
    themeIncarnationsRef.current = themeIncarnations;
  }, [themeIncarnations]);
  const editorStateKeyRef = useRef(editorStateKey);
  useLayoutEffect(() => {
    editorStateKeyRef.current = editorStateKey;
  }, [editorStateKey]);
  const pendingCountsRef = useRef<Record<string, number>>({});
  const revisionsRef = useRef<Record<string, number>>({});
  const latestOutcomesRef = useRef<Record<string, boolean>>({});
  const committedKey = `${editorStateKey}:${JSON.stringify(committed)}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: committedKey is the value-stable proxy for `committed`.
  useEffect(() => {
    setScheme(draftsRef.current[editorStateKey] ?? committed);
  }, [committedKey]);

  const [paste, setPaste] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pasteAnnouncement, setPasteAnnouncement] = useState('');
  const yaml = base16ToYaml(scheme);
  const yamlCopyKey = `${editorStateKey}:${yaml}`;
  const [refusedYamlCopyKey, setRefusedYamlCopyKey] = useState<string | null>(null);
  if (refusedYamlCopyKey !== null && refusedYamlCopyKey !== yamlCopyKey) {
    setRefusedYamlCopyKey(null);
  }
  const yamlCopy = useCopyAction(yaml, {
    valueId: YAML_BOX_ID,
    onFailed: () => flushSync(() => setRefusedYamlCopyKey(yamlCopyKey)),
  });
  const [autoSaveStatuses, setAutoSaveStatuses] = useState<
    Record<string, 'saving' | 'saved' | 'problem'>
  >({});
  const autoSaveStatus = autoSaveStatuses[editorStateKey] ?? 'idle';
  const [hoveredSlot, setHoveredSlot] = useState<Base16Slot | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<Base16Slot>('base00');

  function setWorkingScheme(next: Base16Scheme) {
    draftsRef.current[editorStateKey] = next;
    setScheme(next);
  }

  function preview(next: Base16Scheme) {
    if (!isActive) return;
    applyColorThemeToDom({
      selection,
      modePreference,
      slotMode,
      themes: themes.map((theme) =>
        theme.id === editingThemeId
          ? {
              ...theme,
              kind: next.variant,
              scheme: next,
              toTokens: () => base16ToTokens(next),
            }
          : theme,
      ),
    });
    setTheme(next.variant === 'dark' ? 'dark' : 'light');
  }

  function persistSavedTheme(next: Base16Scheme) {
    const id = editingThemeId;
    const incarnation = themeIncarnation;
    const lifecycleKey = editorStateKey;
    draftsRef.current[lifecycleKey] = next;
    const revision = (revisionsRef.current[lifecycleKey] ?? 0) + 1;
    revisionsRef.current[lifecycleKey] = revision;
    pendingCountsRef.current[lifecycleKey] = (pendingCountsRef.current[lifecycleKey] ?? 0) + 1;
    setAutoSaveStatuses((current) => ({ ...current, [lifecycleKey]: 'saving' }));
    void updateTheme({ id, scheme: next }).then((result) => {
      const discardLifecycle = () => {
        delete draftsRef.current[lifecycleKey];
        delete pendingCountsRef.current[lifecycleKey];
        delete revisionsRef.current[lifecycleKey];
        delete latestOutcomesRef.current[lifecycleKey];
        setAutoSaveStatuses((current) => {
          const nextStatuses = { ...current };
          delete nextStatuses[lifecycleKey];
          return nextStatuses;
        });
      };
      const superseded = !result.ok && result.reason === 'superseded';
      if (superseded || (themeIncarnationsRef.current[id] ?? 0) !== incarnation) {
        discardLifecycle();
        return;
      }
      if (revision === revisionsRef.current[lifecycleKey]) {
        latestOutcomesRef.current[lifecycleKey] = result.ok;
        if (result.ok) void refreshSavedThemes();
      }
      const remaining = Math.max(0, (pendingCountsRef.current[lifecycleKey] ?? 1) - 1);
      pendingCountsRef.current[lifecycleKey] = remaining;
      if (remaining === 0) {
        const saved = latestOutcomesRef.current[lifecycleKey] === true;
        const savedCurrentDraft = saved && draftsRef.current[lifecycleKey] === next;
        if (savedCurrentDraft) {
          delete draftsRef.current[lifecycleKey];
          if (editorStateKeyRef.current === lifecycleKey) setScheme(next);
        } else if (!saved) {
          const current = applicationStateRef.current;
          if (
            current.editorStateKey === lifecycleKey &&
            current.selection[current.slotMode] === id
          ) {
            applyColorThemeToDom({
              selection: current.selection,
              modePreference: current.modePreference,
              slotMode: current.slotMode,
              themes: current.themes,
            });
            setTheme(current.committed.variant === 'dark' ? 'dark' : 'light');
          }
        }
        setAutoSaveStatuses((current) => {
          const nextStatuses = { ...current };
          if (saved && !savedCurrentDraft) delete nextStatuses[lifecycleKey];
          else nextStatuses[lifecycleKey] = savedCurrentDraft ? 'saved' : 'problem';
          return nextStatuses;
        });
      }
    });
  }

  function onPick(slot: Base16Slot, value: string) {
    const next = { ...scheme, palette: { ...scheme.palette, [slot]: value } };
    setWorkingScheme(next);
    if (isHexColor(value)) preview(next);
  }

  function commit(slot: Base16Slot, value: string) {
    if (!isHexColor(value)) return;
    persistSavedTheme({ ...scheme, palette: { ...scheme.palette, [slot]: value } });
  }

  function importThemeText(value: string) {
    const result = parseBase16Scheme(value);
    if (!result.ok) {
      setPasteError(describeParseError(result.error, t));
      setPasteAnnouncement('');
      return false;
    }
    setPasteError(null);
    setPaste('');
    setPasteAnnouncement(t`Theme imported.`);
    setWorkingScheme(result.scheme);
    preview(result.scheme);
    persistSavedTheme(result.scheme);
    return true;
  }

  function pasteTheme(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pastedText = event.clipboardData.getData('text/plain');
    if (!pastedText) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const nextValue = `${target.value.slice(0, start)}${pastedText}${target.value.slice(end)}`;
    setPaste(nextValue);
    setPasteAnnouncement('');
    importThemeText(nextValue);
  }

  function reset() {
    const next = {
      ...DEFAULT_CUSTOM_SCHEME,
      name: scheme.name,
      ...(scheme.author ? { author: scheme.author } : {}),
    };
    setWorkingScheme(next);
    setPasteError(null);
    preview(next);
    persistSavedTheme(next);
  }

  return (
    <section
      aria-labelledby="settings-custom-theme-title"
      className="space-y-3"
      data-section="custom-theme"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3
            ref={headingRef}
            id="settings-custom-theme-title"
            tabIndex={-1}
            className="scroll-mt-6 font-medium text-sm **:data-[slot=entity-name]:font-semibold"
          >
            {renderLocalizedMessage(msg({ message: 'Editing {0}' }), {
              0: renderEntityName(scheme.name),
            })}
          </h3>
          <p className="text-1sm text-muted-foreground">
            {isActive
              ? t`Edits apply live and save automatically to this theme.`
              : t`Changes save automatically to this theme.`}
          </p>
          <p
            role="status"
            aria-live="polite"
            className={cn(
              'text-xs text-muted-foreground',
              autoSaveStatus === 'problem' && 'text-destructive',
            )}
          >
            {autoSaveStatus === 'saving'
              ? t`Saving changes…`
              : autoSaveStatus === 'saved'
                ? t`Changes saved automatically.`
                : autoSaveStatus === 'problem'
                  ? t`Couldn’t save changes. Try editing a color again.`
                  : t`Changes save automatically.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <CopyLabelButton
            action={yamlCopy}
            label={t`Copy as YAML`}
            variant="outline-mono"
            size="sm"
          />
          <Button variant="ghost-mono" size="sm" onClick={reset} className="text-muted-foreground">
            {t`Reset`}
          </Button>
          <Button
            size="sm"
            onClick={(event) => {
              focusEditToggle(event.currentTarget, editingThemeId);
              selectThemeToEdit(null);
            }}
          >
            {t`Done`}
          </Button>
        </div>
      </div>

      <ThemePreviewCanvas scheme={scheme} highlightSlot={hoveredSlot} className="w-full" />

      <ColorWorkbench
        scheme={scheme}
        selectedSlot={selectedSlot}
        onSelectSlot={setSelectedSlot}
        onPick={onPick}
        commit={commit}
        onSlotFocus={setHoveredSlot}
        colorsLabel={t`Theme colors`}
        selectLabel={(slot) => t`Select ${slot} — ${BASE16_SLOT_ROLES[slot]}`}
        colorLabel={(slot) => t`${slot} color — ${BASE16_SLOT_ROLES[slot]}`}
        hexLabel={(slot) => t`${slot} hex value`}
        copyLabel={t`Copy`}
        invalidHint={t`Enter a 6-digit hex like #1A2B3C`}
      />

      {refusedYamlCopyKey === yamlCopyKey ? (
        <Field className="space-y-1.5 border-t pt-3">
          <FieldLabel htmlFor={YAML_BOX_ID} className="text-1sm text-muted-foreground">
            {t`This theme as YAML`}
          </FieldLabel>
          <Textarea
            id={YAML_BOX_ID}
            value={yaml}
            readOnly
            spellCheck={false}
            rows={3}
            className="font-mono text-1sm"
          />
          <CopyFailureLine action={yamlCopy} />
        </Field>
      ) : null}

      <Field invalid={pasteError !== null} className="space-y-1.5 border-t pt-3">
        <FieldLabel htmlFor={PASTE_BOX_ID} className="text-1sm text-muted-foreground">
          {t`Import a base16 theme`}
        </FieldLabel>
        <Textarea
          id={PASTE_BOX_ID}
          value={paste}
          spellCheck={false}
          rows={3}
          placeholder={
            'system: "base16"\nname: "Ayu Dark"\nvariant: "dark"\npalette:\n  base00: "#0f1419"\n  base01: "#131721"'
          }
          aria-invalid={pasteError !== null}
          aria-describedby={
            pasteError
              ? 'custom-theme-import-help custom-theme-import-error'
              : 'custom-theme-import-help'
          }
          onPaste={pasteTheme}
          onBlur={() => {
            if (paste.trim()) importThemeText(paste);
          }}
          onChange={(e) => {
            setPaste(e.target.value);
            setPasteAnnouncement('');
            if (pasteError) setPasteError(null);
          }}
          className="font-mono text-1sm"
          data-testid="custom-theme-import"
        />
        {pasteError ? (
          <FieldError match id="custom-theme-import-error" data-testid="custom-theme-import-error">
            {pasteError}
          </FieldError>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span id="custom-theme-import-help" className="text-xs text-muted-foreground">
            {t`Paste YAML or JSON in either base16 layout to overwrite this theme. Use Copy as YAML to export it.`}{' '}
            <TextLink href={SCHEMES_URL} external>
              {t`Browse hundreds of themes`}
            </TextLink>
          </span>
        </div>
        <span role="status" aria-live="polite" className="sr-only">
          {pasteAnnouncement}
        </span>
      </Field>
    </section>
  );
}
