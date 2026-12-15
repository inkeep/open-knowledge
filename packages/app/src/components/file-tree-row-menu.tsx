import { type ReactNode, useEffect, useEffectEvent } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';

function pressedInRowMenu(event: Event): boolean {
  return event
    .composedPath()
    .some(
      (entry) => entry instanceof HTMLElement && entry.dataset.fileTreeContextMenuRoot === 'true',
    );
}

export function FileTreeRowMenu({
  onClose,
  className,
  children,
}: {
  readonly onClose: () => void;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const closeOnOutsidePress = useEffectEvent((event: PointerEvent) => {
    if (!pressedInRowMenu(event)) onClose();
  });
  useEffect(() => {
    const listener = (event: PointerEvent) => closeOnOutsidePress(event);
    document.addEventListener('pointerdown', listener);
    return () => document.removeEventListener('pointerdown', listener);
  }, []);
  return (
    <DropdownMenu
      open
      modal={false}
      onOpenChange={(open, details) => {
        if (!open && details.reason !== 'outside-press') onClose();
      }}
    >
      <DropdownMenuTrigger
        nativeButton={false}
        render={
          <span
            aria-hidden="true"
            tabIndex={-1}
            data-file-tree-context-menu-root="true"
            className="block size-px"
          />
        }
      />
      <DropdownMenuContent
        sideOffset={0}
        align="start"
        data-file-tree-context-menu-root="true"
        className={className}
        finalFocus={false}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
