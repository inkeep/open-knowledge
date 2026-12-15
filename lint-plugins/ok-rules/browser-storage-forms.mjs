export const RULE_NAME = 'no-raw-browser-storage';

export const ACCESSOR = 'packages/app/src/lib/browser-storage/web-storage.ts';

export const EXEMPTIONS_FILE = 'lint-plugins/ok-rules/browser-storage-exemptions.json';

export const COUNT_EVERY_SITE_ENV = 'OK_BROWSER_STORAGE_COUNT_EVERY_SITE';

export const RAW_BROWSER_STORAGE = Object.freeze({
  globals: Object.freeze(['localStorage', 'sessionStorage']),
  events: Object.freeze(['storage']),
  entryPoints: Object.freeze([
    {
      module: 'packages/app/src/lib/data/persisted-resources',
      names: ['readPersisted', 'bindPersistedWrite'],
    },
  ]),
});

export const UNLISTED_PREFIX = 'Browser storage reached directly (';
export const NO_REASON_PREFIX = 'App-wide storage scope with no reason.';

export function parseExemptions(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${EXEMPTIONS_FILE} is not valid JSON: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${EXEMPTIONS_FILE} must hold one object mapping a file to a count.`);
  }
  for (const [file, count] of Object.entries(parsed)) {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(
        `${EXEMPTIONS_FILE}: the entry for ${file} is ${JSON.stringify(count)}; each entry is a positive whole number of sites, and a file with none has no entry.`,
      );
    }
  }
  return new Map(Object.entries(parsed));
}
