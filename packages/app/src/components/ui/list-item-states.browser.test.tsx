import { screen } from '@testing-library/react';
import { Trash2Icon } from 'lucide-react';
import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  emulateForcedColors,
  expectIconsVisible,
  expectReadable,
  fill,
  highlight,
  row,
} from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './base-context-menu';
import {
  DropdownMenu as BaseMenu,
  DropdownMenuCheckboxItem as BaseMenuCheckboxItem,
  DropdownMenuContent as BaseMenuContent,
  DropdownMenuItem as BaseMenuItem,
  DropdownMenuLinkItem as BaseMenuLinkItem,
  DropdownMenuRadioGroup as BaseMenuRadioGroup,
  DropdownMenuRadioItem as BaseMenuRadioItem,
  DropdownMenuSeparator as BaseMenuSeparator,
  DropdownMenuShortcut as BaseMenuShortcut,
  DropdownMenuSub as BaseMenuSub,
  DropdownMenuSubContent as BaseMenuSubContent,
  DropdownMenuSubTrigger as BaseMenuSubTrigger,
  DropdownMenuTrigger as BaseMenuTrigger,
} from './base-dropdown-menu';
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarShortcut,
  MenubarTrigger,
} from './base-menubar';
import {
  Select as BaseSelect,
  SelectContent as BaseSelectContent,
  SelectItem as BaseSelectItem,
  SelectSeparator as BaseSelectSeparator,
  SelectTrigger as BaseSelectTrigger,
  SelectValue as BaseSelectValue,
} from './base-select';
import { Separator as BaseSeparator } from './base-separator';
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from './combobox';
import { Command, CommandGroup, CommandItem, CommandList, CommandSeparator } from './command';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './dropdown-menu';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';

const PERCEPTIBLE_FILL_STEP = 1.05;

const ROW_KINDS = [
  {
    name: 'command list row',
    render: () =>
      renderWithI18n(
        <Command>
          <CommandList>
            <CommandItem value="other">
              <span className="rounded-sm border bg-muted px-1">O</span>
              <span>Other</span>
              <span className="text-muted-foreground">other note</span>
            </CommandItem>
            <CommandItem value="current" isCurrent>
              <span className="rounded-sm border bg-muted px-1">C</span>
              <span>Current</span>
              <span className="text-muted-foreground">current note</span>
            </CommandItem>
          </CommandList>
        </Command>,
      ),
  },
  {
    name: 'dropdown menu row',
    render: () =>
      renderWithI18n(
        <DropdownMenu open modal={false}>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>
              <span className="rounded-sm border bg-muted px-1">O</span>
              <span>Other</span>
              <span className="text-muted-foreground">other note</span>
            </DropdownMenuItem>
            <DropdownMenuItem isCurrent>
              <span className="rounded-sm border bg-muted px-1">C</span>
              <span>Current</span>
              <span className="text-muted-foreground">current note</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      ),
  },
];

function edgeLine(label: string) {
  const style = getComputedStyle(row(label), '::before');
  return {
    style: style.borderInlineStartStyle,
    width: style.borderInlineStartWidth,
    color: rgba(style.borderInlineStartColor).slice(0, 3),
    left: style.left,
    height: Number.parseFloat(style.height),
  };
}

function expectCurrentEdgeLine(label: string) {
  const edge = edgeLine('Current');
  expect(edge.style, label).toBe('solid');
  expect(edge.width, label).toBe('3px');
  expect(edge.left, `${label}: edge line on the leading edge`).toBe('0px');
  expect(edge.height, `${label}: edge line height`).toBeGreaterThanOrEqual(
    row('Current').getBoundingClientRect().height / 2,
  );
  expect(fillContrast(edge.color, fill('Current')), `${label}: edge line`).toBeGreaterThanOrEqual(
    3,
  );
  expect(edgeLine('Other').width, label).toBe('0px');
}

describe('the current row', () => {
  withAppStylesheet();

  for (const kind of ROW_KINDS) {
    for (const theme of THEME_CASES) {
      test(`of a ${kind.name} stands apart from plain and highlighted rows, carries an edge line and keeps its text readable in ${theme.id} ${theme.kind}`, async () => {
        applyTheme(theme);
        kind.render();
        const label = `${kind.name} ${theme.id} ${theme.kind}`;

        await highlight('Other');
        const otherHighlighted = fill('Other');
        const current = fill('Current');
        expectReadable(['Current', 'current note'], `${label} current row`);
        expectCurrentEdgeLine(`${label} current row`);

        await highlight('Current');
        const otherPlain = fill('Other');
        const currentHighlighted = fill('Current');
        expectReadable(['Current', 'current note'], `${label} highlighted current row`);
        expectCurrentEdgeLine(`${label} highlighted current row`);

        for (const [first, second, pair] of [
          [current, otherPlain, 'current against plain'],
          [current, otherHighlighted, 'current against highlighted'],
          [currentHighlighted, current, 'highlight on the current row'],
        ] as const)
          expect(fillContrast(first, second), `${label}: ${pair}`).toBeGreaterThanOrEqual(
            PERCEPTIBLE_FILL_STEP,
          );
        expect(Number(getComputedStyle(row('Current')).fontWeight)).toBeGreaterThan(
          Number(getComputedStyle(row('Other')).fontWeight),
        );
      });
    }
  }
});

describe('under forced colors, where fills are replaced', () => {
  withAppStylesheet();

  for (const kind of ROW_KINDS) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`a ${kind.name} keeps the current edge line and shows the highlight in the system highlight color, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        kind.render();
        const label = `${kind.name} forced colors ${scheme}`;

        await highlight('Other');
        const canvas = fill('Current');
        expect(fillContrast(fill('Other'), canvas), `${label}: highlight`).toBeGreaterThanOrEqual(
          3,
        );
        expectReadable(['Other', 'other note', 'O'], `${label} highlighted row`);
        expectCurrentEdgeLine(`${label} current row`);

        await highlight('Current');
        expect(
          fillContrast(fill('Current'), fill('Other')),
          `${label}: highlight on the current row`,
        ).toBeGreaterThanOrEqual(3);
        expectReadable(['Current', 'current note', 'C'], `${label} highlighted current row`);
        expectCurrentEdgeLine(`${label} highlighted current row`);
      });
    }
  }

  for (const scheme of ['light', 'dark'] as const) {
    test(`a destructive menu row shows the same system highlight, with its text and icon readable on it, ${scheme}`, async () => {
      await emulateForcedColors(scheme);
      renderWithI18n(
        <DropdownMenu open modal={false}>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
            <DropdownMenuItem variant="destructive">
              <Trash2Icon aria-hidden="true" data-testid="delete-icon" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      const label = `destructive menu row forced colors ${scheme}`;

      await highlight('Delete');
      const highlighted = fill('Delete');
      expect(
        fillContrast(highlighted, fill('Rename')),
        `${label}: highlight`,
      ).toBeGreaterThanOrEqual(3);
      expectReadable(['Delete'], label);
      const icon = rgba(getComputedStyle(screen.getByTestId('delete-icon')).color).slice(0, 3);
      expect(fillContrast(icon, highlighted), `${label}: icon`).toBeGreaterThanOrEqual(3);
    });
  }

  for (const scheme of ['light', 'dark'] as const) {
    test(`a menu row highlighted by focus alone, as the published page's menu script does it, shows the system highlight, ${scheme}`, async () => {
      await emulateForcedColors(scheme);
      renderWithI18n(
        <div role="menu">
          <div role="menuitem" tabIndex={-1} className={LIST_ITEM_HIGHLIGHT_CLASSES}>
            Copy link
          </div>
          <div role="menuitem" tabIndex={-1} className={LIST_ITEM_HIGHLIGHT_CLASSES}>
            Export as PDF
          </div>
        </div>,
      );
      const label = `focused menu row forced colors ${scheme}`;

      screen.getByText('Copy link').focus();
      expect(
        fillContrast(fill('Copy link'), fill('Export as PDF')),
        `${label}: highlight`,
      ).toBeGreaterThanOrEqual(3);
      expectReadable(['Copy link'], label);
    });
  }

  for (const scheme of ['light', 'dark'] as const) {
    test(`a command row that holds focus but not the list's selection shows no highlight, ${scheme}`, async () => {
      await emulateForcedColors(scheme);
      renderWithI18n(
        <Command>
          <CommandList>
            {['Selected', 'Focused', 'Plain'].map((label) => (
              <CommandItem key={label} value={label} asChild>
                <a href={`#${label}`} tabIndex={-1}>
                  {label}
                </a>
              </CommandItem>
            ))}
          </CommandList>
        </Command>,
      );
      await vi.waitFor(() => expect(row('Selected').getAttribute('data-selected')).toBe('true'));

      row('Focused').focus();
      expect(document.activeElement).toBe(row('Focused'));
      expect(row('Focused').getAttribute('data-selected')).toBe('false');
      expect(
        fillContrast(fill('Selected'), fill('Plain')),
        `forced colors ${scheme}: selected row`,
      ).toBeGreaterThanOrEqual(3);
      expect(fillContrast(fill('Focused'), fill('Plain')), `forced colors ${scheme}`).toBeLessThan(
        PERCEPTIBLE_FILL_STEP,
      );
    });
  }
});

const PLAIN = 'Plain row';
const TARGET = 'Target row';

function opens(ui: ReactElement, open?: () => Promise<void>) {
  return async () => {
    renderWithI18n(ui);
    await open?.();
    await vi.waitFor(() => row(TARGET));
  };
}

const radixDropdown = (rows: ReactElement) =>
  opens(
    <DropdownMenu open modal={false}>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>{rows}</DropdownMenuContent>
    </DropdownMenu>,
  );

const contextMenu = (rows: ReactElement) =>
  opens(
    <ContextMenu>
      <ContextMenuTrigger>Menu</ContextMenuTrigger>
      <ContextMenuContent>{rows}</ContextMenuContent>
    </ContextMenu>,
    () => userEvent.click(screen.getByText('Menu'), { button: 'right' }),
  );

const menubar = (rows: ReactElement) =>
  opens(
    <Menubar>
      <MenubarMenu defaultOpen>
        <MenubarTrigger>Menu</MenubarTrigger>
        <MenubarContent>{rows}</MenubarContent>
      </MenubarMenu>
    </Menubar>,
  );

const baseMenu = (rows: ReactElement) =>
  opens(
    <BaseMenu open>
      <BaseMenuTrigger>Menu</BaseMenuTrigger>
      <BaseMenuContent>{rows}</BaseMenuContent>
    </BaseMenu>,
  );

function TwoRowCombobox() {
  const anchor = useComboboxAnchor();
  return (
    <Combobox items={[PLAIN, TARGET]} multiple defaultOpen defaultValue={[TARGET]}>
      <ComboboxChips ref={anchor}>
        <ComboboxChipsInput aria-label="Rows" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

const MENU_ROW_KINDS = [
  {
    name: 'dropdown menu checkbox row',
    icons: true,
    open: radixDropdown(
      <>
        <DropdownMenuCheckboxItem>{PLAIN}</DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem checked>{TARGET}</DropdownMenuCheckboxItem>
      </>,
    ),
  },
  {
    name: 'dropdown menu radio row',
    icons: true,
    open: radixDropdown(
      <DropdownMenuRadioGroup value="target">
        <DropdownMenuRadioItem value="plain">{PLAIN}</DropdownMenuRadioItem>
        <DropdownMenuRadioItem value="target">{TARGET}</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>,
    ),
  },
  {
    name: 'dropdown submenu row',
    icons: true,
    open: radixDropdown(
      <>
        <DropdownMenuItem>{PLAIN}</DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{TARGET}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem>Nested</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </>,
    ),
  },
  {
    name: 'context menu row',
    icons: false,
    open: contextMenu(
      <>
        <ContextMenuItem>{PLAIN}</ContextMenuItem>
        <ContextMenuItem>{TARGET}</ContextMenuItem>
      </>,
    ),
  },
  {
    name: 'context menu checkbox row',
    icons: true,
    open: contextMenu(
      <>
        <ContextMenuCheckboxItem>{PLAIN}</ContextMenuCheckboxItem>
        <ContextMenuCheckboxItem checked>{TARGET}</ContextMenuCheckboxItem>
      </>,
    ),
  },
  {
    name: 'context menu radio row',
    icons: true,
    open: contextMenu(
      <ContextMenuRadioGroup value="target">
        <ContextMenuRadioItem value="plain">{PLAIN}</ContextMenuRadioItem>
        <ContextMenuRadioItem value="target">{TARGET}</ContextMenuRadioItem>
      </ContextMenuRadioGroup>,
    ),
  },
  {
    name: 'context submenu row',
    icons: true,
    open: contextMenu(
      <>
        <ContextMenuItem>{PLAIN}</ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>{TARGET}</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuItem>Nested</ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
      </>,
    ),
  },
  {
    name: 'menubar row',
    icons: false,
    open: menubar(
      <>
        <MenubarItem>{PLAIN}</MenubarItem>
        <MenubarItem>{TARGET}</MenubarItem>
      </>,
    ),
  },
  {
    name: 'menubar checkbox row',
    icons: true,
    open: menubar(
      <>
        <MenubarCheckboxItem>{PLAIN}</MenubarCheckboxItem>
        <MenubarCheckboxItem checked>{TARGET}</MenubarCheckboxItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu row',
    icons: false,
    open: baseMenu(
      <>
        <BaseMenuItem>{PLAIN}</BaseMenuItem>
        <BaseMenuItem>{TARGET}</BaseMenuItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu link row',
    icons: false,
    open: baseMenu(
      <>
        <BaseMenuItem>{PLAIN}</BaseMenuItem>
        <BaseMenuLinkItem href="#target">{TARGET}</BaseMenuLinkItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu checkbox row',
    icons: true,
    open: baseMenu(
      <>
        <BaseMenuCheckboxItem>{PLAIN}</BaseMenuCheckboxItem>
        <BaseMenuCheckboxItem checked>{TARGET}</BaseMenuCheckboxItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu radio row',
    icons: true,
    open: baseMenu(
      <BaseMenuRadioGroup value="target">
        <BaseMenuRadioItem value="plain">{PLAIN}</BaseMenuRadioItem>
        <BaseMenuRadioItem value="target">{TARGET}</BaseMenuRadioItem>
      </BaseMenuRadioGroup>,
    ),
  },
  {
    name: 'Base UI submenu row',
    icons: true,
    open: baseMenu(
      <>
        <BaseMenuItem>{PLAIN}</BaseMenuItem>
        <BaseMenuSub>
          <BaseMenuSubTrigger>{TARGET}</BaseMenuSubTrigger>
          <BaseMenuSubContent>
            <BaseMenuItem>Nested</BaseMenuItem>
          </BaseMenuSubContent>
        </BaseMenuSub>
      </>,
    ),
  },
  {
    name: 'Base UI select option',
    icons: true,
    open: opens(
      <BaseSelect
        open
        value="target"
        items={[
          { value: 'plain', label: PLAIN },
          { value: 'target', label: TARGET },
        ]}
      >
        <BaseSelectTrigger aria-label="Rows">
          <BaseSelectValue />
        </BaseSelectTrigger>
        <BaseSelectContent>
          <BaseSelectItem value="plain">{PLAIN}</BaseSelectItem>
          <BaseSelectItem value="target">{TARGET}</BaseSelectItem>
        </BaseSelectContent>
      </BaseSelect>,
    ),
  },
  {
    name: 'combobox option',
    icons: true,
    open: opens(<TwoRowCombobox />),
  },
];

describe('every other menu and list row, under forced colors', () => {
  withAppStylesheet();

  for (const kind of MENU_ROW_KINDS) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`a highlighted ${kind.name} fills with the system highlight and keeps its text and icons readable, while other rows draw no outline, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        await kind.open();
        const label = `${kind.name} forced colors ${scheme}`;

        await highlight(PLAIN);
        if (kind.icons) expectIconsVisible(TARGET, `${label} plain row`);

        await highlight(TARGET);
        expect(
          fillContrast(fill(TARGET), fill(PLAIN)),
          `${label}: highlight`,
        ).toBeGreaterThanOrEqual(3);
        expectReadable([TARGET], `${label} highlighted row`);
        if (kind.icons) expectIconsVisible(TARGET, `${label} highlighted row`);
        expect(getComputedStyle(row(PLAIN)).outlineStyle, `${label}: plain row outline`).toBe(
          'none',
        );
      });
    }
  }
});

const DIMMED = 'Dimmed row';

const DIMMED_ROW_MENUS = [
  {
    name: 'menu bar',
    open: menubar(
      <>
        <MenubarItem>
          {TARGET}
          <MenubarShortcut>Ctrl+T</MenubarShortcut>
        </MenubarItem>
        <MenubarItem disabled>
          {DIMMED}
          <MenubarShortcut>Ctrl+D</MenubarShortcut>
        </MenubarItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu',
    open: baseMenu(
      <>
        <BaseMenuItem>
          {TARGET}
          <BaseMenuShortcut>Ctrl+T</BaseMenuShortcut>
        </BaseMenuItem>
        <BaseMenuItem disabled>
          {DIMMED}
          <BaseMenuShortcut>Ctrl+D</BaseMenuShortcut>
        </BaseMenuItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu, destructive rows',
    open: baseMenu(
      <>
        <BaseMenuItem variant="destructive">
          <Trash2Icon />
          {TARGET}
        </BaseMenuItem>
        <BaseMenuItem variant="destructive" disabled>
          <Trash2Icon />
          {DIMMED}
        </BaseMenuItem>
      </>,
    ),
  },
];

const DIMMED_ROW_APPEARANCES = [
  ...THEME_CASES.map((theme) => ({
    name: `${theme.id} ${theme.kind}`,
    apply: async () => applyTheme(theme),
  })),
  ...(['light', 'dark'] as const).map((scheme) => ({
    name: `forced colors ${scheme}`,
    apply: () => emulateForcedColors(scheme),
  })),
];

function blend(top: readonly number[], alpha: number, bottom: readonly number[]) {
  return bottom.slice(0, 3).map((channel, index) => top[index] * alpha + channel * (1 - alpha));
}

function paintedRow(label: string) {
  const item = row(label);
  const part = item.firstElementChild;
  if (item.parentElement === null) throw new Error(`${label} has no menu around it`);
  if (part === null) throw new Error(`${label} has no shortcut or icon inside it`);
  const style = getComputedStyle(item);
  const group = Number(style.opacity);
  const under = textMeasurement(item.parentElement).background;
  const background = rgba(style.backgroundColor);
  const fillAlpha = background[3];
  const fillPainted = blend(background, fillAlpha * group, under);
  const contrastOf = (color: string) => {
    const text = rgba(color);
    const textAlpha = text[3];
    const localAlpha = textAlpha + fillAlpha * (1 - textAlpha);
    const localText = text
      .slice(0, 3)
      .map(
        (channel, index) => channel * textAlpha + background[index] * fillAlpha * (1 - textAlpha),
      );
    const textPainted = under.map(
      (channel, index) => localText[index] * group + channel * (1 - localAlpha * group),
    );
    return fillContrast(textPainted, fillPainted);
  };
  return {
    fill: fillPainted.map((channel) => Number(channel.toFixed(4))),
    textContrast: contrastOf(style.color),
    partContrast: contrastOf(getComputedStyle(part).color),
  };
}

async function keyboardHighlight(label: string, key: '{ArrowDown}' | '{ArrowUp}') {
  await userEvent.keyboard(key);
  await vi.waitFor(() => {
    expect(row(label).hasAttribute('data-highlighted')).toBe(true);
    paintedRow(label);
  });
}

describe('a dimmed menu row that has keyboard focus', () => {
  withAppStylesheet();

  for (const menu of DIMMED_ROW_MENUS) {
    for (const appearance of DIMMED_ROW_APPEARANCES) {
      test(`in the ${menu.name} shows the same highlight as an enabled row while its text and its shortcut or icon stay dimmed, ${appearance.name}`, async () => {
        await appearance.apply();
        await menu.open();
        const label = `${menu.name} ${appearance.name}`;

        await highlight(TARGET);
        await keyboardHighlight(DIMMED, '{ArrowDown}');
        const dimmed = paintedRow(DIMMED);
        await keyboardHighlight(TARGET, '{ArrowUp}');
        const enabled = paintedRow(TARGET);

        expect(dimmed.fill, `${label}: highlight fill`).toEqual(enabled.fill);
        expect(dimmed.textContrast, `${label}: dimmed text`).toBeLessThan(enabled.textContrast);
        expect(dimmed.partContrast, `${label}: dimmed shortcut or icon`).toBeLessThan(
          enabled.partContrast,
        );
      });
    }
  }
});

const SEPARATOR_KINDS = [
  {
    name: 'dropdown menu',
    open: radixDropdown(
      <>
        <DropdownMenuItem>{PLAIN}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem>{TARGET}</DropdownMenuItem>
      </>,
    ),
  },
  {
    name: 'context menu',
    open: contextMenu(
      <>
        <ContextMenuItem>{PLAIN}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem>{TARGET}</ContextMenuItem>
      </>,
    ),
  },
  {
    name: 'Base UI menu',
    open: baseMenu(
      <>
        <BaseMenuItem>{PLAIN}</BaseMenuItem>
        <BaseMenuSeparator />
        <BaseMenuItem>{TARGET}</BaseMenuItem>
      </>,
    ),
  },
  {
    name: 'select',
    open: opens(
      <BaseSelect open value="target">
        <BaseSelectTrigger aria-label="Rows">
          <BaseSelectValue />
        </BaseSelectTrigger>
        <BaseSelectContent>
          <BaseSelectItem value="plain">{PLAIN}</BaseSelectItem>
          <BaseSelectSeparator />
          <BaseSelectItem value="target">{TARGET}</BaseSelectItem>
        </BaseSelectContent>
      </BaseSelect>,
    ),
  },
  {
    name: 'command list',
    open: opens(
      <Command>
        <CommandList>
          <CommandGroup>
            <CommandItem value="plain">{PLAIN}</CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup>
            <CommandItem value="target">{TARGET}</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>,
    ),
  },
  {
    name: 'Base UI toolbar',
    open: async () => {
      renderWithI18n(
        <div className="flex flex-col bg-popover p-1">
          <span>{PLAIN}</span>
          <BaseSeparator />
          <span>{TARGET}</span>
        </div>,
      );
    },
  },
];

function separatorContrast() {
  const separator = document.querySelector('[data-slot$="separator"]');
  if (separator?.parentElement == null) throw new Error('No separator rendered');
  return fillContrast(
    textMeasurement(separator).background,
    textMeasurement(separator.parentElement).background,
  );
}

describe('menu and toolbar separators, under forced colors', () => {
  withAppStylesheet();

  for (const kind of SEPARATOR_KINDS) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`a ${kind.name} separator stays visible against the menu, ${scheme}`, async () => {
        await emulateForcedColors(scheme);
        await kind.open();

        await vi.waitFor(() =>
          expect(
            separatorContrast(),
            `${kind.name} forced colors ${scheme}`,
          ).toBeGreaterThanOrEqual(3),
        );
      });
    }
  }
});
