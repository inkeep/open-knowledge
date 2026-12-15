import type { HocuspocusProvider } from '@hocuspocus/provider';
import { localeDirection } from '@inkeep/openknowledge-core/i18n/direction';
import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import type { SlidePreviewCopy } from '@inkeep/openknowledge-core/slides-preview';
import { useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import { useDocumentAccess } from '@/editor/document-access';

export function useSlidePreviewCopy(provider?: HocuspocusProvider): Required<SlidePreviewCopy> {
  const { t, i18n } = useLingui();
  const { resolvedTheme } = useTheme();
  const { canEdit } = useDocumentAccess(provider);
  const locale = SUPPORTED_LOCALES.find((candidate) => candidate === i18n.locale) ?? 'en';
  return {
    title: t`Slide preview`,
    unavailable: canEdit
      ? t`Preview unavailable. Source editing still works.`
      : t`Preview unavailable.`,
    frontmatter: t`Unsupported slide frontmatter`,
    syntax: t`Unsupported slide syntax`,
    asset: t`Slide image must be an available brain image`,
    limit: t`Slide preview exceeds the size limit`,
    capacity: t`Too many slide previews. Close another preview and try again.`,
    runtime: t`Slide runtime unavailable`,
    access: t`Access was refused. Check your sign-in and brain permissions.`,
    toolchain: t`Slidev isn't installed on this computer.`,
    outdated: t`This brain's server is running an older version of OpenKnowledge, which can't preview slides.`,
    outdatedRestart: t`In the editor, choose Restart with this app's version in the slide preview, then choose Try again here.`,
    retry: t`Try again`,
    offline: t`Preview offline`,
    location: t`Line ${'{line}'}, column ${'{column}'}`,
    locale,
    direction: localeDirection(locale),
    colorScheme: resolvedTheme === 'dark' ? 'dark' : 'light',
  };
}
