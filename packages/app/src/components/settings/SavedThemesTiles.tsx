import {
  deriveSavedThemeName,
  parseSavedThemeId,
} from '@inkeep/openknowledge-core/theme/theme-plugins';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import {
  base16ToTokens,
  type ColorTheme,
  type ColorThemeSelection,
  type ColorThemeSelectionInput,
  DEFAULT_CUSTOM_SCHEME,
  resolveColorThemeSelection,
} from '@/lib/color-themes';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type SaveSavedThemeResult, useSavedThemes } from '@/lib/saved-themes-client';
import { toast } from '@/lib/toast';
import { ColorThemePicker, type ColorThemePickerProps } from './ColorThemePicker';

interface SavedThemesTilesProps
  extends Omit<
    ColorThemePickerProps,
    'themes' | 'unavailableThemes' | 'selection' | 'onAssign' | 'createTileRef'
  > {
  appearance: ColorThemeSelectionInput | undefined;
  onAssign: (
    slot: 'light' | 'dark',
    id: string,
    selection: ColorThemeSelection,
    themes: readonly ColorTheme[],
  ) => void;
}

const DELETE_UNDO_DURATION_MS = 12_000;

export function SavedThemesTiles({ appearance, onAssign, ...pickerProps }: SavedThemesTilesProps) {
  const { t } = useLingui();
  const {
    canSaveThemes,
    themes,
    warnings,
    loadError,
    refresh,
    deleteTheme,
    createTheme: createSavedTheme,
    editingThemeId,
    themeEditorOpen,
    selectThemeToEdit,
  } = useSavedThemes();
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const createNameRef = useRef<HTMLInputElement>(null);
  const pendingEditThemeIdRef = useRef<string | null>(null);
  const createTileRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const selection = resolveColorThemeSelection(appearance, themes);
  const deletableThemes = themes.flatMap((theme) => {
    const parsed = parseSavedThemeId(theme.id);
    if (!parsed.ok || !theme.scheme) return [];
    return [{ id: theme.id, stem: parsed.stem, label: theme.label, scheme: theme.scheme }];
  });

  async function restoreTheme(
    theme: { label: string },
    restore: () => Promise<SaveSavedThemeResult>,
  ) {
    const result = await restore();
    if (result.ok) {
      await refresh();
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Restored {0}.' }), {
          0: renderEntityName(theme.label),
        }),
        tone: 'success',
      });
      return;
    }
    if (result.reason === 'superseded') return;
    if (result.reason === 'name-taken') {
      toast.show({
        title: renderLocalizedMessage(
          msg({ message: 'Couldn’t restore {0}. That name is already in use.' }),
          { 0: renderEntityName(theme.label) },
        ),
        tone: 'error',
      });
      return;
    }
    toast.show({
      title: renderLocalizedMessage(msg({ message: 'Couldn’t restore {0}. Try again.' }), {
        0: renderEntityName(theme.label),
      }),
      tone: 'error',
    });
  }

  async function removeTheme(id: string): Promise<boolean> {
    const theme = deletableThemes.find((candidate) => candidate.id === id);
    if (!theme) {
      toast.show({ title: t`Couldn’t delete this theme. Refresh and try again.`, tone: 'error' });
      return false;
    }

    const result = await deleteTheme(theme.id);
    if (!result.ok) {
      if (result.reason === 'unexpected')
        toast.show({
          title: renderLocalizedMessage(msg({ message: 'Couldn’t delete {0}. Try again.' }), {
            0: renderEntityName(theme.label),
          }),
          tone: 'error',
        });
      return false;
    }

    if (editingThemeId === theme.id) selectThemeToEdit(null);
    await refresh();
    if (!result.existed) {
      toast.show({
        title: renderLocalizedMessage(msg({ message: '{0} was already deleted.' }), {
          0: renderEntityName(theme.label),
        }),
      });
      return true;
    }
    const deletedTheme = { label: result.scheme.name };
    toast.show({
      title: renderLocalizedMessage(msg({ message: 'Deleted {0}.' }), {
        0: renderEntityName(deletedTheme.label),
      }),
      lifetime: { kind: 'timed', ms: DELETE_UNDO_DURATION_MS },
      actions: {
        main: {
          kind: 'act',
          label: t`Undo`,
          onSelect: () => restoreTheme(deletedTheme, result.restore),
        },
      },
    });
    return true;
  }

  async function createTheme(event: SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault();
    if (isCreating) return;

    const derived = deriveSavedThemeName(createName);
    if (!derived.ok) {
      setCreateError(t`Enter a name for this theme.`);
      createNameRef.current?.focus();
      return;
    }

    const activeSlot = pickerProps.slotMode ?? 'light';
    const activeTheme = themes.find((theme) => theme.id === selection[activeSlot]);
    const seed = activeTheme?.scheme ?? DEFAULT_CUSTOM_SCHEME;
    const scheme = {
      name: derived.name,
      variant: seed.variant,
      palette: { ...seed.palette },
    };

    setCreateError(null);
    setIsCreating(true);
    const result = await createSavedTheme({ name: derived.name, scheme });
    if (!result.ok && result.reason === 'superseded') {
      setIsCreating(false);
      return;
    }
    if (!result.ok) {
      setCreateError(
        result.reason === 'name-taken'
          ? t`A saved theme already uses this name.`
          : result.reason === 'name-invalid'
            ? t`Enter a valid theme name.`
            : result.reason === 'limit-reached'
              ? t`You have the most saved themes an account can keep. Delete one before creating another.`
              : t`Couldn’t create this theme. Try again.`,
      );
      setIsCreating(false);
      createNameRef.current?.focus();
      return;
    }

    const createdTheme: ColorTheme = {
      id: result.id,
      label: scheme.name,
      kind: scheme.variant,
      scheme,
      toTokens: () => base16ToTokens(scheme),
    };
    onAssign(activeSlot, result.id, selection, [...themes, createdTheme]);
    await refresh();
    setCreateName('');
    pendingEditThemeIdRef.current = result.id;
    setCreateOpen(false);
    setIsCreating(false);
  }

  const unavailableThemes = warnings.map((warning) => {
    const parsed = parseSavedThemeId(warning.id);
    return {
      key: warning.id,
      label: parsed.ok ? parsed.stem : warning.id,
      problem:
        warning.reason === 'unreadable'
          ? t`This theme couldn’t be read`
          : t`This isn’t a usable base16 theme`,
      detail: t`This theme can’t be used until it is fixed.`,
    };
  });
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {loadError ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 px-3 py-2 text-sm text-foreground"
        >
          <span>{t`Saved themes couldn’t load. The last available theme list is still shown.`}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => void refresh()}>
            {t`Try again`}
          </Button>
        </div>
      ) : null}
      <ColorThemePicker
        {...pickerProps}
        selection={selection}
        themes={themes}
        unavailableThemes={unavailableThemes}
        editControl={{
          themeIds: themes
            .filter((theme) => theme.id.startsWith('saved-'))
            .map((theme) => theme.id),
          selectedId: themeEditorOpen ? editingThemeId : null,
          onSelect: selectThemeToEdit,
        }}
        deleteControl={{
          themeIds: deletableThemes.map((theme) => theme.id),
          onDelete: removeTheme,
        }}
        createControl={canSaveThemes ? { onCreate: () => setCreateOpen(true) } : undefined}
        createTileRef={createTileRef}
        onAssign={(slot, id) => onAssign(slot, id, selection, themes)}
      />
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!isCreating) setCreateOpen(open);
        }}
      >
        <DialogContent
          finalFocus={() => {
            const pendingId = pendingEditThemeIdRef.current;
            if (pendingId === null) return createTileRef.current;
            pendingEditThemeIdRef.current = null;
            selectThemeToEdit(pendingId);
            return false;
          }}
        >
          <DialogHeader className="gap-2">
            <DialogTitle>{t`Name your theme`}</DialogTitle>
            <DialogDescription>{t`Give it a name before editing its colors.`}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <form id="create-saved-theme-form" noValidate onSubmit={createTheme}>
              <Field invalid={createError !== null}>
                <FieldLabel htmlFor="create-saved-theme-name">{t`Theme name`}</FieldLabel>
                <Input
                  ref={createNameRef}
                  id="create-saved-theme-name"
                  value={createName}
                  autoFocus
                  autoComplete="off"
                  required
                  readOnly={isCreating}
                  aria-invalid={createError !== null}
                  aria-describedby={createError ? 'create-saved-theme-error' : undefined}
                  onChange={(event) => {
                    setCreateName(event.target.value);
                    if (createError) setCreateError(null);
                  }}
                />
                {createError ? (
                  <FieldError match id="create-saved-theme-error">
                    {createError}
                  </FieldError>
                ) : null}
              </Field>
            </form>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isCreating}
              onClick={() => setCreateOpen(false)}
            >
              {t`Cancel`}
            </Button>
            <Button type="submit" form="create-saved-theme-form" disabled={isCreating}>
              {isCreating ? t`Creating…` : t`Create & edit`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
