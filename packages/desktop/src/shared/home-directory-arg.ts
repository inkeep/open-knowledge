const HOME_DIRECTORY_ARG_PREFIX = '--ok-home-directory=';

export function homeDirectoryArg(homeDirectory: string): string {
  return `${HOME_DIRECTORY_ARG_PREFIX}${homeDirectory}`;
}

export function homeDirectoryOf(argv: readonly string[]): string | undefined {
  const value = argv
    .find((arg) => arg.startsWith(HOME_DIRECTORY_ARG_PREFIX))
    ?.slice(HOME_DIRECTORY_ARG_PREFIX.length);
  return value === undefined || value === '' ? undefined : value;
}
