import { renderToString } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { tagDocEntryOf } from '../../components/command-palette-tag-search.ts';
import { TagDialogBody } from './TagDialog.tsx';

describe('TagDialogBody', () => {
  test('loading state renders a placeholder paragraph', () => {
    const html = renderToString(
      <TagDialogBody fetchState={{ kind: 'loading' }} tag="proj" onSelectDoc={() => {}} />,
    );
    expect(html).toContain('tag-dialog-loading');
    expect(html).toContain('Loading');
  });

  test('idle state renders a placeholder (mirrors loading)', () => {
    const html = renderToString(
      <TagDialogBody fetchState={{ kind: 'idle' }} tag="proj" onSelectDoc={() => {}} />,
    );
    expect(html).toContain('tag-dialog-loading');
  });

  test('error state surfaces the message', () => {
    const html = renderToString(
      <TagDialogBody
        fetchState={{ kind: 'error', message: 'Server error: 503' }}
        tag="proj"
        onSelectDoc={() => {}}
      />,
    );
    expect(html).toContain('tag-dialog-error');
    expect(html).toContain('Server error: 503');
  });

  test('empty docs list shows the singleton-doc explanation', () => {
    const html = renderToString(
      <TagDialogBody
        fetchState={{ kind: 'ready', docs: [] }}
        tag="solitary"
        onSelectDoc={() => {}}
      />,
    );
    expect(html).toContain('tag-dialog-empty');
    expect(html).toContain('solitary');
    expect(html).toContain('Only the current document');
  });

  test('renders a row per doc, with title + (when distinct) docName subtext', () => {
    const html = renderToString(
      <TagDialogBody
        fetchState={{
          kind: 'ready',
          docs: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              path: 'alpha.md',
              title: 'Alpha title',
              matchingTags: ['proj'],
            },
            {
              id: '00000000-0000-4000-8000-000000000002',
              path: 'beta.mdx',
              title: 'beta',
              matchingTags: [],
            },
          ].map(tagDocEntryOf),
        }}
        tag="proj"
        onSelectDoc={() => {}}
      />,
    );
    expect(html).toContain('Alpha title');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html).not.toContain('alpha.md');
    expect(html).not.toContain('beta.mdx');
    expect(html.match(/data-testid="tag-dialog-row-match"/g)?.length).toBe(1);
    expect(html).toContain('data-tag="proj"');
    const rowMatches = html.match(/data-testid="tag-dialog-row"/g);
    expect(rowMatches).not.toBeNull();
    expect(rowMatches?.length).toBe(2);
  });
});
