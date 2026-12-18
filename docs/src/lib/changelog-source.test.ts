import { describe, expect, test } from 'vitest';
import { buildChangelogSourceFiles } from './changelog-source.ts';
import type { ReleaseNote } from './releases.ts';
import { CHANGELOG_TIMELINE_LIMIT } from './site.ts';

function note(tag: string): ReleaseNote {
  return {
    tag,
    title: tag,
    publishedAt: '2026-07-01T00:00:00Z',
    bodyHtml: `<p>${tag}</p>`,
    htmlUrl: `https://github.com/inkeep/openknowledge/releases/tag/${tag}`,
  };
}

type Files = ReturnType<typeof buildChangelogSourceFiles>['files'];
type PageFile = Extract<Files[number], { type: 'page' }>;

const isPage = (f: Files[number]): f is PageFile => f.type === 'page';

function releasePages(files: Files): PageFile[] {
  return files.filter(isPage).filter((f) => f.slugs?.length === 1);
}

function indexPage(files: Files): PageFile | undefined {
  return files.filter(isPage).find((f) => f.slugs?.length === 0);
}

describe('buildChangelogSourceFiles', () => {
  test('caps the index timeline but emits a page for every release', () => {
    const releases = Array.from({ length: CHANGELOG_TIMELINE_LIMIT + 12 }, (_, i) =>
      note(`v1.${i}.0`),
    );
    const { files } = buildChangelogSourceFiles(releases);

    expect(indexPage(files)?.data.releases).toHaveLength(CHANGELOG_TIMELINE_LIMIT);
    expect(releasePages(files)).toHaveLength(releases.length);
  });

  test('shows the NEWEST releases on the timeline (fetch is already newest-first)', () => {
    const releases = Array.from({ length: CHANGELOG_TIMELINE_LIMIT + 5 }, (_, i) =>
      note(`v1.${i}.0`),
    );
    const shown = indexPage(buildChangelogSourceFiles(releases).files)?.data.releases ?? [];
    expect(shown[0]?.tag).toBe('v1.0.0');
    expect(shown.at(-1)?.tag).toBe(`v1.${CHANGELOG_TIMELINE_LIMIT - 1}.0`);
  });

  test('does not cap when there are fewer releases than the limit', () => {
    const releases = [note('v1.1.0'), note('v1.0.0')];
    const { files } = buildChangelogSourceFiles(releases);
    expect(indexPage(files)?.data.releases).toHaveLength(2);
    expect(releasePages(files)).toHaveLength(2);
  });

  test('the timeline and feed list only v1 and later, while every v0 release keeps its own page', () => {
    const releases = [note('v2.0.0'), note('v1.0.0'), note('v0.89.23'), note('v0.9.0')];
    const { files } = buildChangelogSourceFiles(releases);

    expect(indexPage(files)?.data.releases.map((release) => release.tag)).toEqual([
      'v2.0.0',
      'v1.0.0',
    ]);
    expect(releasePages(files).map((page) => page.slugs?.[0])).toEqual([
      'v2.0.0',
      'v1.0.0',
      'v0.89.23',
      'v0.9.0',
    ]);
  });

  test('before the first v1 stable the timeline is empty', () => {
    const { files } = buildChangelogSourceFiles([note('v0.89.23')]);
    expect(indexPage(files)?.data.releases).toEqual([]);
    expect(releasePages(files)).toHaveLength(1);
  });
});
