import {
  parseStructuredConsoleMessage,
  prepareCapturedConsoleMessage,
} from '@inkeep/openknowledge-core/logging/renderer-log';
import { expect, test } from 'vitest';
import { stuckSaveLogLine } from './sync-stuck-log';

const FIELDS = { event: 'ok-sync-save-stuck', projectKind: 'cloud', pageCount: 20 };

function captured(line: string) {
  return parseStructuredConsoleMessage(prepareCapturedConsoleMessage(line));
}

function row(documentPath: string) {
  return { documentPath, open: true, attached: true, unsyncedChanges: 0, buffered: false };
}

test('pages that fit are logged whole as structured rows', () => {
  const rows = [row('launch-burndown'), row('team/roadmap')];
  expect(captured(stuckSaveLogLine(FIELDS, rows))?.fields).toEqual({ ...FIELDS, pages: rows });
});

test('pages with long nested names stay structured in the desktop log, keeping the rows that fit', () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(`${'deeply/nested/folder/'.repeat(10)}page-${index}`),
  );
  const parsed = captured(stuckSaveLogLine(FIELDS, rows));
  expect(parsed?.event).toBe('ok-sync-save-stuck');
  expect(parsed?.fields.pageCount).toBe(20);
  const logged = parsed?.fields.pages;
  expect(Array.isArray(logged) && logged.length > 0 && logged.length < rows.length).toBe(true);
  expect(logged).toEqual(rows.slice(0, Array.isArray(logged) ? logged.length : 0));
});

test('a page whose name alone exceeds the limit is left out, and the pages after it that fit are still logged', () => {
  const rows = [row('x'.repeat(20_000)), row('roadmap'), row('pricing')];
  const parsed = captured(stuckSaveLogLine(FIELDS, rows));
  expect(parsed?.fields).toEqual({ ...FIELDS, pages: [row('roadmap'), row('pricing')] });
});
