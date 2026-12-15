import { escapeRegExp } from '../util/escape-regexp.ts';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from './openknowledge-dir.ts';

export const TERMINAL_SETTINGS_VARIANTS = ['mcp'] as const;

export type TerminalSettingsVariant = (typeof TERMINAL_SETTINGS_VARIANTS)[number];

const TERMINAL_SETTINGS_DIR = `${OPENKNOWLEDGE_DIR}/${LOCAL_DIR}/terminal` as const;

export function terminalSettingsRelPath(
  variant: TerminalSettingsVariant,
): `${typeof TERMINAL_SETTINGS_DIR}/claude-settings-${TerminalSettingsVariant}.json` {
  return `${TERMINAL_SETTINGS_DIR}/claude-settings-${variant}.json`;
}

export const TERMINAL_SETTINGS_REL_RE = new RegExp(
  `^${escapeRegExp(TERMINAL_SETTINGS_DIR)}/claude-settings-(?:${TERMINAL_SETTINGS_VARIANTS.map(escapeRegExp).join('|')})\\.json$`,
  'u',
);
