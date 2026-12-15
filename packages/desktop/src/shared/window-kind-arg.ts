import type { OkDesktopWindowKind } from './bridge-contract.ts';

const WINDOW_KIND_ARG_PREFIX = '--ok-window-kind=';

const WINDOW_KINDS: Readonly<Record<OkDesktopWindowKind, true>> = {
  main: true,
  'lone-file': true,
  note: true,
  terminal: true,
};

function isWindowKind(value: string): value is OkDesktopWindowKind {
  return Object.hasOwn(WINDOW_KINDS, value);
}

export function windowKindArg(kind: OkDesktopWindowKind): string {
  return `${WINDOW_KIND_ARG_PREFIX}${kind}`;
}

export function windowKindOf(argv: readonly string[]): OkDesktopWindowKind | undefined {
  const value = argv
    .find((arg) => arg.startsWith(WINDOW_KIND_ARG_PREFIX))
    ?.slice(WINDOW_KIND_ARG_PREFIX.length);
  return value !== undefined && isWindowKind(value) ? value : undefined;
}
