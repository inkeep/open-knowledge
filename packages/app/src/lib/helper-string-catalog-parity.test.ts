import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  errorToastMessage,
  MAX_DISPATCH_ATTEMPTS,
  retryActionLabel,
} from '@/components/handoff/useHandoffDispatch';
import { formatContainerAriaLabel } from '@/editor/utils/editor-strings';
import { extractedMessages } from '../../scripts/lingui-message-origins.mjs';
import { MIGRATED_MODULES } from './helper-string-catalog-parity.reads';

const APP_ROOT = join(import.meta.dir, '..', '..');
const LOCALES_DIR = join(import.meta.dir, '..', 'locales', 'en');

const messageIds = new Set<string>();
const originCounts = new Map<string, number>();

function unescapePo(value: string): string {
  return value.replace(/\\(["\\ntr])/g, (_, ch: string) =>
    ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch,
  );
}

beforeAll(async () => {
  const extracted = await extractedMessages(
    APP_ROOT,
    MIGRATED_MODULES.map(([path]) => path),
  );
  for (const { origins } of extracted) {
    for (const path of origins) originCounts.set(path, (originCounts.get(path) ?? 0) + 1);
  }
  for (const line of readFileSync(join(LOCALES_DIR, 'messages.po'), 'utf8').split('\n')) {
    const id = /^msgid "(.*)"$/.exec(line);
    if (id?.[1]) messageIds.add(unescapePo(id[1]));
  }
  expect(messageIds.size).toBeGreaterThan(2000);
});

describe('every migrated helper module contributes its messages to the catalog', () => {
  for (const [path, messages] of MIGRATED_MODULES) {
    it(`${path} contributes ${messages}`, () => {
      expect(originCounts.get(path) ?? 0).toBe(messages);
    });
  }
});

describe('helper messages round-trip to a catalog id with named placeholders', () => {
  const cases: ReadonlyArray<readonly [name: string, produce: () => string]> = [
    ['handoff: first failure', () => errorToastMessage('{displayName}', 1)],
    [
      'handoff: penultimate failure',
      () => errorToastMessage('{displayName}', MAX_DISPATCH_ATTEMPTS - 1),
    ],
    ['handoff: final failure', () => errorToastMessage('{displayName}', MAX_DISPATCH_ATTEMPTS)],
    ['handoff: retry label', () => retryActionLabel(1) ?? ''],
    ['handoff: last-retry label', () => retryActionLabel(MAX_DISPATCH_ATTEMPTS - 1) ?? ''],
    [
      'editor: empty container label',
      () => formatContainerAriaLabel('{componentLabel}', undefined, 0),
    ],
  ];

  for (const [name, produce] of cases) {
    it(name, () => {
      expect(messageIds.has(produce())).toBe(true);
    });
  }
});
