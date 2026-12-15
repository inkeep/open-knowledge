import type { ComponentProps } from 'react';
import * as ContextMenu from '@/components/ui/base-context-menu';
import * as DropdownMenu from '@/components/ui/base-dropdown-menu';

export type SkillMenuKind = 'context' | 'dropdown';

type MenuKindProp = { menuKind: SkillMenuKind };

export function SkillMenuGroup({
  menuKind,
  ...props
}: MenuKindProp & ComponentProps<typeof DropdownMenu.DropdownMenuGroup>) {
  return menuKind === 'context' ? (
    <ContextMenu.ContextMenuGroup {...props} />
  ) : (
    <DropdownMenu.DropdownMenuGroup {...props} />
  );
}

export function SkillMenuItem({
  menuKind,
  ...itemProps
}: MenuKindProp & ComponentProps<typeof DropdownMenu.DropdownMenuItem>) {
  const Item = menuKind === 'context' ? ContextMenu.ContextMenuItem : DropdownMenu.DropdownMenuItem;
  return <Item {...itemProps} />;
}

export function SkillMenuSeparator({
  menuKind,
  ...props
}: MenuKindProp & ComponentProps<typeof DropdownMenu.DropdownMenuSeparator>) {
  return menuKind === 'context' ? (
    <ContextMenu.ContextMenuSeparator {...props} />
  ) : (
    <DropdownMenu.DropdownMenuSeparator {...props} />
  );
}

export function SkillMenuSub({
  menuKind,
  ...props
}: MenuKindProp & ComponentProps<typeof DropdownMenu.DropdownMenuSub>) {
  return menuKind === 'context' ? (
    <ContextMenu.ContextMenuSub {...props} />
  ) : (
    <DropdownMenu.DropdownMenuSub {...props} />
  );
}

export function SkillMenuSubContent({
  menuKind,
  ...props
}: MenuKindProp & ComponentProps<typeof ContextMenu.ContextMenuSubContent>) {
  return menuKind === 'context' ? (
    <ContextMenu.ContextMenuSubContent {...props} />
  ) : (
    <DropdownMenu.DropdownMenuSubContent {...props} />
  );
}

export function SkillMenuSubTrigger({
  menuKind,
  ...props
}: MenuKindProp & ComponentProps<typeof DropdownMenu.DropdownMenuSubTrigger>) {
  return menuKind === 'context' ? (
    <ContextMenu.ContextMenuSubTrigger {...props} />
  ) : (
    <DropdownMenu.DropdownMenuSubTrigger {...props} />
  );
}
