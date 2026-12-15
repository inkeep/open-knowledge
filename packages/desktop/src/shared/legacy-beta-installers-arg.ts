const LEGACY_BETA_INSTALLERS_ARG_PREFIX = '--ok-legacy-beta-installers=';

export function legacyBetaInstallersArg(usesLegacyBetaInstallers: boolean): string {
  return `${LEGACY_BETA_INSTALLERS_ARG_PREFIX}${usesLegacyBetaInstallers ? '1' : '0'}`;
}

export function usesLegacyBetaInstallersOf(argv: readonly string[]): boolean {
  return (
    argv
      .find((arg) => arg.startsWith(LEGACY_BETA_INSTALLERS_ARG_PREFIX))
      ?.slice(LEGACY_BETA_INSTALLERS_ARG_PREFIX.length) === '1'
  );
}
