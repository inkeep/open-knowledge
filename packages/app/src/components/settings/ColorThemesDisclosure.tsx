import { ChevronRight } from 'lucide-react';
import { type Ref, Suspense, useRef } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Skeleton } from '@/components/ui/skeleton';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { type SavedThemeEditorValue, useOptionalSavedThemeEditor } from '@/lib/saved-themes-client';
import { SettingsSearchedText } from '@/settings/kit/settings-action-row';
import { useSettingsEntryText } from '@/settings/search/settings-search';

const ColorThemesPanel = lazyWithPreload(async () => ({
  default: (await import('./ColorThemesPanel')).ColorThemesPanel,
}));

function preloadPanel(): void {
  void ColorThemesPanel.preload();
}

function useEditorReveal(nonce: number): Ref<HTMLHeadingElement> {
  const acknowledged = useRef(nonce);
  return (heading) => {
    if (heading === null || acknowledged.current === nonce) return;
    acknowledged.current = nonce;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    heading.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'instant' : 'smooth' });
    heading.focus({ preventScroll: true });
  };
}

function PanelPending() {
  return (
    <div aria-busy="true" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      <Skeleton className="aspect-[4/3]" />
      <Skeleton className="aspect-[4/3]" />
      <Skeleton className="aspect-[4/3]" />
    </div>
  );
}

export function ColorThemesDisclosure() {
  const tools = useOptionalSavedThemeEditor();
  if (tools === null) return null;
  return <Disclosure tools={tools} />;
}

function Disclosure({ tools }: { tools: SavedThemeEditorValue }) {
  const headingRef = useEditorReveal(tools.themeEditorOpenNonce);
  const label = useSettingsEntryText('appearance.colorThemes').label;
  return (
    <Collapsible
      open={tools.colorThemesOpen}
      onOpenChange={tools.setColorThemesOpen}
      className="flex flex-col gap-3"
    >
      <CollapsibleTrigger
        render={<Button variant="ghost" size="sm" />}
        className="group w-fit gap-1.5 px-1.5 text-1sm text-muted-foreground hover:text-foreground"
        onPointerEnter={preloadPanel}
        onFocus={preloadPanel}
      >
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 transition-transform group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
        />
        <SettingsSearchedText>{label}</SettingsSearchedText>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Suspense fallback={<PanelPending />}>
          <ColorThemesPanel editorHeadingRef={headingRef} />
        </Suspense>
      </CollapsibleContent>
    </Collapsible>
  );
}
