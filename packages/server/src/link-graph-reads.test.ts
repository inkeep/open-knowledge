import { describe, expect, test, vi } from 'vitest';
import { createLinkGraphReads, type LinkGraphIndexPort } from './link-graph-reads.ts';

function fixture() {
  const getDeadLinks = vi.fn<LinkGraphIndexPort['getDeadLinks']>(async () => [
    { target: 'gone', sources: [{ source: 'alpha', anchor: null, snippet: 'see [gone](gone)' }] },
  ]);
  const reads = createLinkGraphReads({
    linkIndex: { getDeadLinks } as unknown as LinkGraphIndexPort,
    listDocNames: () => ['alpha', 'beta'],
    isSafeDocName: () => true,
    pageOf: (docName) => ({
      id: `ref:${docName}`,
      path: `${docName}.md`,
      title: docName,
      metadata: { cluster: undefined, category: undefined, tags: undefined },
    }),
    folderOf: () => undefined,
    resolveAlias: (docName) => docName,
  });
  return { reads, getDeadLinks };
}

describe('dead link reads', () => {
  test('an omitted filter reports the whole brain', async () => {
    const { reads, getDeadLinks } = fixture();

    const result = await reads.deadLinks(undefined);

    expect(result.items).toEqual([
      { target: 'gone', sources: [{ id: 'ref:alpha', path: 'alpha.md', title: 'alpha' }] },
    ]);
    expect(getDeadLinks).toHaveBeenCalledWith(['alpha', 'beta'], undefined);
  });

  test('an empty selection reports no links and scans nothing', async () => {
    const { reads, getDeadLinks } = fixture();

    expect(await reads.deadLinks([])).toEqual({ items: [] });
    expect(getDeadLinks).not.toHaveBeenCalled();
  });
});
