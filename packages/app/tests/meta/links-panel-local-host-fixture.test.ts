import { BacklinksSuccessSchema, FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';
import { brainListingUrl } from '../brain-listing.test-helper';
import { withHarnessLocalHost } from '../integration/local-kind-characterization.test-helper';
import { cliFetch, fetchBacklinks, fetchForwardLinks } from '../integration/test-harness';
import {
  backlinkFacts,
  fileItemFacts,
  LINKED_TEXT_DOCUMENTS,
  LINKS_PANEL_FOLDER,
  RECORDED_BACKLINKS,
  RECORDED_FILE_ITEMS,
  RECORDED_FORWARD_LINKS,
} from './links-panel-local-host-fixture.test-helper';

async function answered(response: Promise<Response>): Promise<unknown> {
  const reply = await response;
  if (!reply.ok) throw new Error(`${reply.url} answered ${reply.status}: ${await reply.text()}`);
  return reply.json();
}

describe('the recorded local host the Links tab DOM test serves', () => {
  test('still answers the recorded backlinks and forward links for its folder', async () => {
    await withHarnessLocalHost(LINKS_PANEL_FOLDER, async ({ port }) => {
      for (const [path, recorded] of RECORDED_BACKLINKS) {
        await expect
          .poll(
            async () =>
              backlinkFacts(
                BacklinksSuccessSchema.parse(await answered(fetchBacklinks(port, path))),
              ),
            { timeout: 15_000 },
          )
          .toEqual(backlinkFacts(recorded));
      }

      for (const [path, recorded] of RECORDED_FORWARD_LINKS) {
        expect(await answered(fetchForwardLinks(port, path))).toEqual(recorded);
      }
    });
  }, 60_000);

  test('still lists the recorded files, with page titles, on this lane', async () => {
    await withHarnessLocalHost(LINKS_PANEL_FOLDER, async ({ port }) => {
      const response = await cliFetch(brainListingUrl(port));
      expect(response.status).toBe(200);
      const listed = FilePageSchema.parse(await response.json()).items;
      expect(listed.map(fileItemFacts)).toEqual(RECORDED_FILE_ITEMS.map(fileItemFacts));
      expect(
        LINKED_TEXT_DOCUMENTS.map(({ documentPath }) => {
          const item = listed.find((candidate) => candidate.path === documentPath);
          return item?.kind === 'document' ? item.documentType : null;
        }),
      ).toEqual(LINKED_TEXT_DOCUMENTS.map(() => 'text'));
    });
  }, 60_000);
});
