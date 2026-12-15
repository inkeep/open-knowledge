import { describe, expect, it } from 'vitest';
import {
  BUG_REPORT_CONSENT_ITEM_IDS,
  BUG_REPORT_ITEM_IDS,
  BUG_REPORT_ITEMS,
  type BugReportHostContext,
  bugReportConsent,
  bugReportItemsFor,
  DOCUMENT_HISTORY_WINDOW_MS,
  initialBugReportSelection,
} from './bug-report-consent.ts';

const NOTHING: BugReportHostContext = {
  screenshotCaptured: false,
  screenCaptureSupported: false,
  crashDumpFound: false,
  openedFromChat: false,
  documentOpen: false,
  detailedDiagnosticsProvider: false,
  signedIn: false,
};

const EVERYTHING: BugReportHostContext = {
  screenshotCaptured: true,
  screenCaptureSupported: true,
  crashDumpFound: true,
  openedFromChat: true,
  documentOpen: true,
  detailedDiagnosticsProvider: true,
  signedIn: true,
};

describe('bug report consent model', () => {
  it('puts each item in the tier the product decision assigns it', () => {
    const tiers = Object.fromEntries(
      BUG_REPORT_ITEM_IDS.map((id) => [id, BUG_REPORT_ITEMS[id].tier]),
    );
    expect(tiers).toEqual({
      screenshot: 'base',
      environment: 'base',
      errors: 'base',
      appLogs: 'base',
      accountEmail: 'base',
      detailedDiagnostics: 'detailed',
      documentHistory: 'detailed',
      agentConversation: 'detailed',
      crashDump: 'detailed',
      screenRecording: 'detailed',
      contactEmail: 'detailed',
    });
  });

  it('starts every Base item included and every Detailed item off', () => {
    for (const id of BUG_REPORT_ITEM_IDS) {
      const item = BUG_REPORT_ITEMS[id];
      expect({ id, included: item.defaultIncluded }).toEqual({
        id,
        included: item.tier === 'base',
      });
    }
    expect(initialBugReportSelection()).toEqual({
      screenshot: true,
      detailedDiagnostics: false,
      documentHistory: false,
      agentConversation: false,
      crashDump: false,
      screenRecording: false,
      contactEmail: false,
    });
  });

  it('labels the crash-relevant items Recommended without ticking them', () => {
    const recommended = BUG_REPORT_ITEM_IDS.filter(
      (id) => BUG_REPORT_ITEMS[id].recommendedAfterCrash,
    );
    expect(recommended).toEqual(['detailedDiagnostics', 'crashDump']);
    for (const id of recommended) expect(BUG_REPORT_ITEMS[id].defaultIncluded).toBe(false);
  });

  it('lets a person remove the screenshot but not the other Base items', () => {
    const controls = Object.fromEntries(
      BUG_REPORT_ITEM_IDS.filter((id) => BUG_REPORT_ITEMS[id].tier === 'base').map((id) => [
        id,
        BUG_REPORT_ITEMS[id].control,
      ]),
    );
    expect(controls).toEqual({
      screenshot: 'removable',
      environment: 'included',
      errors: 'included',
      appLogs: 'included',
      accountEmail: 'included',
    });
  });

  it('offers each host only the parts it can collect', () => {
    expect(bugReportItemsFor('desktop', EVERYTHING)).toEqual([
      'screenshot',
      'errors',
      'appLogs',
      'accountEmail',
      'detailedDiagnostics',
      'agentConversation',
      'crashDump',
      'screenRecording',
    ]);
    expect(bugReportItemsFor('cloud-web', EVERYTHING)).toEqual([
      'screenshot',
      'environment',
      'errors',
      'accountEmail',
      'detailedDiagnostics',
      'documentHistory',
      'screenRecording',
    ]);
    expect(bugReportItemsFor('cloud-widget', EVERYTHING)).toEqual([
      'screenshot',
      'environment',
      'errors',
      'accountEmail',
      'screenRecording',
    ]);
  });

  it('mounts optional parts only when the host supports them', () => {
    expect(bugReportItemsFor('desktop', NOTHING)).toEqual([
      'errors',
      'appLogs',
      'detailedDiagnostics',
      'contactEmail',
    ]);
    expect(bugReportItemsFor('cloud-web', NOTHING)).toEqual([
      'environment',
      'errors',
      'contactEmail',
    ]);
    expect(bugReportItemsFor('cloud-web', { ...NOTHING, signedIn: true })).toEqual([
      'environment',
      'errors',
      'accountEmail',
    ]);
  });

  it('includes a signed-in desktop account email in place of the typed one', () => {
    expect(bugReportItemsFor('desktop', { ...NOTHING, signedIn: true })).toEqual([
      'errors',
      'appLogs',
      'accountEmail',
      'detailedDiagnostics',
    ]);
  });

  it('offers document history only to a signed-in reporter with a document open', () => {
    expect(bugReportItemsFor('cloud-web', { ...NOTHING, documentOpen: true })).not.toContain(
      'documentHistory',
    );
    expect(
      bugReportItemsFor('cloud-web', { ...NOTHING, documentOpen: true, signedIn: true }),
    ).toContain('documentHistory');
  });

  it('tells a person how far back document history lets support look', () => {
    const hours = DOCUMENT_HISTORY_WINDOW_MS / (60 * 60 * 1000);
    expect(BUG_REPORT_ITEMS.documentHistory.copy.description).toContain(`last ${hours} hours`);
  });

  it('records consent only for items that were offered and ticked', () => {
    const offered = bugReportItemsFor('cloud-web', {
      ...NOTHING,
      documentOpen: true,
      signedIn: true,
    });
    expect(
      bugReportConsent(offered, {
        documentHistory: true,
        crashDump: true,
        screenshot: true,
        contactEmail: false,
      }),
    ).toEqual({
      screenshot: false,
      detailedDiagnostics: false,
      documentHistory: true,
      agentConversation: false,
      crashDump: false,
      screenRecording: false,
      contactEmail: false,
    });
  });

  it('names a consent flag for every item a person can leave out', () => {
    expect(BUG_REPORT_CONSENT_ITEM_IDS).toEqual([
      'screenshot',
      'detailedDiagnostics',
      'documentHistory',
      'agentConversation',
      'crashDump',
      'screenRecording',
      'contactEmail',
    ]);
  });
});
