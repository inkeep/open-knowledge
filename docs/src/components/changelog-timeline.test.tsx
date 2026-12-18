import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ChangelogTimeline } from '@/components/changelog-timeline';

describe('the changelog timeline', () => {
  test('says only that there are no v1 notes to show, and points to the releases on GitHub', () => {
    const html = renderToStaticMarkup(<ChangelogTimeline releases={[]} />);
    expect(html).toContain('No v1 release notes to show yet.');
    expect(html).toContain('href="https://github.com/inkeep/openknowledge/releases"');
    expect(html).not.toContain('is published');
    expect(html).not.toContain('Every release');
  });

  test('lists releases without the empty message once there are some', () => {
    const html = renderToStaticMarkup(
      <ChangelogTimeline
        releases={[
          {
            tag: 'v1.0.0',
            title: 'v1.0.0',
            publishedAt: '2026-12-17T15:00:00Z',
            bodyHtml: '<p>Notes</p>',
            htmlUrl: 'https://github.com/inkeep/openknowledge/releases/tag/v1.0.0',
          },
        ]}
      />,
    );
    expect(html).toContain('v1.0.0');
    expect(html).not.toContain('No v1 release notes to show yet.');
  });
});
