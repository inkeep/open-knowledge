export function offersSpellingLanguages(platform: string | undefined): boolean {
  return platform !== undefined && platform !== 'darwin';
}
