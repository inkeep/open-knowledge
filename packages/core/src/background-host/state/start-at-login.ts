import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { desktopLinuxAutostartFileName } from '../../constants/product.ts';
import {
  START_AT_LOGIN_CHOICES,
  type StartAtLoginChoice,
  type StartAtLoginSystem,
} from '../../local-api/start-at-login.ts';
import { atomicWriteFileSync } from '../../util/atomic-yaml-write.ts';
import type { BackgroundHostPaths } from '../paths.ts';

export const DESKTOP_BACKGROUND_ARGUMENT = '--background';

export function startAtLoginDiagnosticLabel(system: StartAtLoginSystem): string {
  return system.replaceAll('_', '-');
}

export function startAtLoginPath(paths: Pick<BackgroundHostPaths, 'dataDir'>): string {
  return join(paths.dataDir, 'start-at-login.json');
}

function isChoice(value: unknown): value is StartAtLoginChoice {
  return START_AT_LOGIN_CHOICES.some((choice) => choice === value);
}

export function readStartAtLoginChoice(
  paths: Pick<BackgroundHostPaths, 'dataDir'>,
): StartAtLoginChoice {
  let text: string;
  try {
    text = readFileSync(startAtLoginPath(paths), 'utf8');
  } catch {
    return 'off';
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const chosen =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { readonly chosen?: unknown }).chosen
        : undefined;
    return isChoice(chosen) ? chosen : 'off';
  } catch {
    return 'off';
  }
}

export function writeStartAtLoginChoice(
  paths: Pick<BackgroundHostPaths, 'dataDir'>,
  chosen: StartAtLoginChoice,
): void {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(startAtLoginPath(paths), `${JSON.stringify({ chosen })}\n`, {
    mode: 0o600,
  });
}

export interface LinuxAutostartTarget {
  readonly linuxExecutableName: string;
  readonly productName: string;
  readonly executable: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function linuxAutostartPath(
  target: Pick<LinuxAutostartTarget, 'linuxExecutableName' | 'env'>,
): string {
  const env = target.env ?? process.env;
  const configHome = env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), '.config');
  return join(configHome, 'autostart', desktopLinuxAutostartFileName(target));
}

function linuxAutostartEntry(
  target: Pick<LinuxAutostartTarget, 'executable' | 'productName'>,
  chosen: Exclude<StartAtLoginChoice, 'off'>,
): string {
  const quoted = `"${target.executable.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${target.productName}`,
    `Exec=${quoted}${chosen === 'background' ? ` ${DESKTOP_BACKGROUND_ARGUMENT}` : ''}`,
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function turnedOffByDesktop(entry: string): boolean {
  let desktopEntry = false;
  for (const line of entry.split(/\r?\n/)) {
    const group = /^\s*\[(.+)\]\s*$/.exec(line);
    if (group) {
      desktopEntry = group[1] === 'Desktop Entry';
      continue;
    }
    const pair = desktopEntry ? /^\s*([A-Za-z0-9-]+)\s*=\s*(.*?)\s*$/.exec(line) : null;
    if (pair?.[1] === 'Hidden' && pair[2] === 'true') return true;
    if (pair?.[1] === 'X-GNOME-Autostart-enabled' && pair[2] === 'false') return true;
  }
  return false;
}

export function linuxAutostartRegistered(
  target: Pick<LinuxAutostartTarget, 'linuxExecutableName' | 'env'>,
): boolean {
  const file = linuxAutostartPath(target);
  return existsSync(file) && !turnedOffByDesktop(readFileSync(file, 'utf8'));
}

export function writeLinuxAutostart(target: LinuxAutostartTarget, chosen: StartAtLoginChoice) {
  const file = linuxAutostartPath(target);
  if (chosen === 'off') {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, linuxAutostartEntry(target, chosen));
}
