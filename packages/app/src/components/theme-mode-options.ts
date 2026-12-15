import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { type LucideIcon, MonitorIcon, MoonIcon, SunIcon } from 'lucide-react';
import type { ThemePreference } from '@/lib/use-apply-config-theme';

export interface ThemeModeOption {
  readonly value: ThemePreference;
  readonly label: MessageDescriptor;
  readonly Icon: LucideIcon;
}

export const THEME_MODE_OPTIONS: readonly ThemeModeOption[] = [
  { value: 'system', label: msg`System`, Icon: MonitorIcon },
  { value: 'light', label: msg`Light`, Icon: SunIcon },
  { value: 'dark', label: msg`Dark`, Icon: MoonIcon },
];
