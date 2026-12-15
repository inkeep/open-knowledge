import {
  BUG_REPORT_HOSTS,
  BUG_REPORT_ITEM_IDS,
  BUG_REPORT_ITEMS,
  bugReportItemCopy,
} from '@inkeep/openknowledge-core/bug-report-consent';
import { describe, expect, test } from 'vitest';
import { BUG_REPORT_ITEM_MESSAGES, bugReportItemMessages } from './bug-report-consent-copy';
import { i18n } from './i18n';

describe('bug report consent copy', () => {
  test('the dialog translates exactly the copy keys the shared model gives every reporter', () => {
    for (const id of BUG_REPORT_ITEM_IDS) {
      const messages = BUG_REPORT_ITEM_MESSAGES[id];
      expect({
        id,
        label: messages.label.message,
        description: messages.description.message,
      }).toEqual({
        id,
        label: BUG_REPORT_ITEMS[id].copy.label,
        description: BUG_REPORT_ITEMS[id].copy.description,
      });
    }
  });

  test('each host gets the copy the shared model gives that host', () => {
    for (const host of BUG_REPORT_HOSTS)
      for (const id of BUG_REPORT_ITEM_IDS) {
        const messages = bugReportItemMessages(id, host);
        expect({
          host,
          id,
          label: messages.label.message,
          description: messages.description.message,
          details: messages.details?.message,
        }).toEqual({ host, id, ...bugReportItemCopy(id, host) });
      }
  });

  test('every copy key resolves in the shipped English catalog', () => {
    for (const id of BUG_REPORT_ITEM_IDS) {
      const messages = BUG_REPORT_ITEM_MESSAGES[id];
      expect(i18n._(messages.label.id)).toBe(BUG_REPORT_ITEMS[id].copy.label);
      expect(i18n._(messages.description.id)).toBe(BUG_REPORT_ITEMS[id].copy.description);
    }
  });
});
