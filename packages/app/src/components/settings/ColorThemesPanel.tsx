import { Trans, useLingui } from '@lingui/react/macro';
import { RotateCcw } from 'lucide-react';
import { type Ref, useEffect } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useSavedThemes } from '@/lib/saved-themes-client';
import { CustomThemeEditor } from './CustomThemeEditor';
import { SavedThemesTiles } from './SavedThemesTiles';
import { SavedIndicator } from './saved-indicator';
import { useColorThemeAssignment } from './use-color-theme-assignment';

export function ColorThemesPanel({
  editorHeadingRef,
}: {
  editorHeadingRef: Ref<HTMLHeadingElement>;
}) {
  const { t } = useLingui();
  const assignment = useColorThemeAssignment();
  const { themes, editingThemeId, themeEditorOpen, selectThemeToEdit } = useSavedThemes();
  const editableTheme = themes.find(
    (theme) => theme.id === editingThemeId && theme.id.startsWith('saved-') && theme.scheme,
  );
  useEffect(() => {
    if (themeEditorOpen && !editableTheme) selectThemeToEdit(null);
  }, [editableTheme, selectThemeToEdit, themeEditorOpen]);
  const labelText = t`Color theme`;
  const { outcome } = assignment;
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border p-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-1sm text-muted-foreground">
          <Trans>
            Pick a palette for light mode and one for dark mode. The app shows the one for the mode
            it’s in.
          </Trans>
        </p>
        <div className="flex shrink-0 items-center gap-1">
          <SavedIndicator visible={outcome.kind === 'saved'} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-5 w-5 text-muted-foreground opacity-60 hover:opacity-100"
                  onClick={assignment.reset}
                  aria-label={t`Reset ${labelText} to default`}
                >
                  <RotateCcw className="size-3.5" />
                </Button>
              }
            />
            <TooltipContent>
              <Trans>Reset to default</Trans>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
      <SavedThemesTiles
        appearance={assignment.appearance}
        slotMode={assignment.slotMode}
        aria-label={labelText}
        aria-invalid={outcome.kind === 'rejected'}
        onAssign={assignment.assign}
      />
      {outcome.kind === 'rejected' ? (
        <p role="alert" className="text-sm text-destructive">
          {outcome.message}
        </p>
      ) : null}
      {themeEditorOpen && editableTheme ? (
        <CustomThemeEditor headingRef={editorHeadingRef} />
      ) : null}
    </div>
  );
}
