import {
  backgroundCopy,
  type MenuAction,
  type MenuAgentItem,
  type MenuBrainsEntry,
  type MenuIcon,
  type MenuItem,
  type MenuLayout,
  type MenuTone,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';

export type TrayPerform = (action: MenuAction) => void;

export type TrayMenuIcon = (
  icon: MenuIcon,
  tone: MenuTone | null,
) => MenuItemConstructorOptions['icon'] | null;

const withIcon = (
  icon: MenuIcon | null,
  tone: MenuTone | null,
  iconFor: TrayMenuIcon,
): Pick<MenuItemConstructorOptions, 'icon'> => {
  const image = icon === null ? null : iconFor(icon, tone);
  return image === null || image === undefined ? {} : { icon: image };
};

const literal = (text: string): string => text.replaceAll('&', '&&');

const rowLine = (first: string, rest: readonly (string | null)[]): string =>
  literal(
    rest.reduce<string>(
      (label, detail) =>
        detail === null || detail === '' ? label : backgroundCopy('rowLine', { label, detail }),
      first,
    ),
  );

const heading = (label: string): MenuItemConstructorOptions => ({
  label: literal(label),
  enabled: false,
});

const pressable = (
  enabled: boolean,
  action: MenuAction | null,
  perform: TrayPerform,
): Pick<MenuItemConstructorOptions, 'enabled' | 'click'> =>
  !enabled ? { enabled: false } : action === null ? {} : { click: () => perform(action) };

const brainEntry =
  (perform: TrayPerform, iconFor: TrayMenuIcon) =>
  (entry: MenuBrainsEntry): MenuItemConstructorOptions => {
    if (entry.kind === 'separator') return { type: 'separator' };
    if (entry.kind === 'heading') return heading(entry.label);
    return {
      label: rowLine(entry.name, [entry.problem ? entry.note : entry.status]),
      ...(entry.toolTip === undefined ? {} : { toolTip: entry.toolTip }),
      ...withIcon(entry.icon, entry.tone, iconFor),
      ...pressable(entry.enabled, entry.action, perform),
    };
  };

const agentRow = (
  entry: MenuAgentItem,
  perform: TrayPerform,
  iconFor: TrayMenuIcon,
): MenuItemConstructorOptions => ({
  label: rowLine(entry.name, [entry.project, entry.place, entry.seen]),
  ...withIcon(entry.icon, entry.tone, iconFor),
  ...pressable(true, entry.action, perform),
});

export function trayMenuTemplate(
  layout: MenuLayout,
  perform: TrayPerform,
  iconFor: TrayMenuIcon,
): MenuItemConstructorOptions[] {
  const entry = brainEntry(perform, iconFor);
  const submenus = {
    projects: layout.submenus.projects.map(entry),
    agents: layout.submenus.agents.map((agent) => agentRow(agent, perform, iconFor)),
  };
  return layout.items.map((item: MenuItem): MenuItemConstructorOptions => {
    if (item.kind === 'heading' && item.submenu !== undefined && submenus[item.submenu].length > 0)
      return { label: literal(item.label), submenu: submenus[item.submenu] };
    if (item.kind === 'separator' || item.kind === 'heading' || item.kind === 'project')
      return entry(item);
    if (item.kind === 'agent') return agentRow(item, perform, iconFor);
    const icon = withIcon(item.icon, item.tone, iconFor);
    const submenu = item.submenu === null ? [] : submenus[item.submenu];
    if (submenu.length > 0) return { label: literal(item.label), ...icon, submenu };
    return {
      label: literal(item.label),
      ...icon,
      ...pressable(item.enabled, item.action, perform),
    };
  });
}
