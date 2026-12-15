interface MainRootOption {
  readonly flags: string;
  readonly description: string;
  readonly defaultValue?: string;
}

export const MAIN_ROOT_OPTIONS: readonly MainRootOption[] = [
  { flags: '--cwd <path>', description: 'Working directory' },
  {
    flags: '--log-level <level>',
    description: 'Log level: silent, error, warn, info (default), debug, trace',
    defaultValue: 'info',
  },
  { flags: '--no-color', description: 'Disable color output' },
  { flags: '--color', description: 'Force color output' },
];

const longName = (option: MainRootOption) => option.flags.split(' ')[0] ?? option.flags;
const takesValue = (option: MainRootOption) => option.flags.includes(' <');

export const MAIN_ROOT_FLAGS: ReadonlySet<string> = new Set(
  MAIN_ROOT_OPTIONS.filter((option) => !takesValue(option)).map(longName),
);
export const MAIN_ROOT_VALUE_OPTIONS: readonly string[] =
  MAIN_ROOT_OPTIONS.filter(takesValue).map(longName);

export function optionLength(
  argv: readonly string[],
  index: number,
  flags: ReadonlySet<string>,
  values: readonly string[],
): number {
  const token = argv[index];
  if (token === undefined) return 0;
  if (flags.has(token)) return 1;
  if (values.includes(token)) return index + 1 < argv.length ? 2 : 0;
  return values.some((name) => token.startsWith(`${name}=`)) ? 1 : 0;
}

export function mainRootOptionLength(argv: readonly string[], index: number): number {
  return optionLength(argv, index, MAIN_ROOT_FLAGS, MAIN_ROOT_VALUE_OPTIONS);
}
