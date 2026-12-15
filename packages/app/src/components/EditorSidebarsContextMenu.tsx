import { useLingui } from '@lingui/react/macro';
import { ArrowLeftRight } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';

export function EditorSidebarsContextMenu({ children }: { readonly children: ReactNode }) {
  const { t } = useLingui();
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={<div data-editor-sidebars-menu-trigger="" className="contents" />}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-52">
        <ContextMenuItem data-swap-editor-sidebars="" onClick={() => swapEditorSidebars()}>
          <ArrowLeftRight aria-hidden="true" />
          {t`Swap file sidebar and document panel`}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
