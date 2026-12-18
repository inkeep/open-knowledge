import { describe, expect, test, vi } from 'vitest';
import { canPressPreviewLink, parseExternalPreviewLink } from './preview-external-link';
import { buildPreviewIframeHeader, parsePreviewLinkMessage } from './preview-iframe-header';

describe('external preview links', () => {
  test.each([
    '',
    '../doc',
    '//elsewhere.test',
    'https:docs.example/guide',
    'http:/docs.example/guide',
    'javascript:alert(1)',
    'file:///test',
    'data:text/html,foo',
    'blob:https://example.org/id',
    'mailto:a@example.org',
    'openknowledge://page',
    'https://localhost:3000',
    'http://LOCALHOST.',
    'http://0.0.0.0:3000',
    'http://0',
    'https://[::]/',
    'http://[::ffff:0.0.0.0]/',
    'http://127.99.3.2',
    'http://127.1',
    'http://2130706433',
    'https://0x7f000001',
    'http://[::1]:5000',
    'http://[::ffff:127.0.0.1]',
    'http://user@app.test:8080',
    'https://APP.TEST./',
    'http://cloud.test:9000/brain',
  ])('rejects %s', (href) => {
    expect(parseExternalPreviewLink(href, 'app.test', 'https://cloud.test')).toBeNull();
  });

  test('displays the actual ASCII hostname and keeps the normalized URL for opening', () => {
    expect(
      parseExternalPreviewLink('https://app.test:pass@bücher.test:443/a b?q=1#x', 'app.test'),
    ).toEqual({
      href: 'https://app.test:pass@xn--bcher-kva.test/a%20b?q=1#x',
      host: 'xn--bcher-kva.test',
      pathPreview: '/a%20b',
    });
    expect(parseExternalPreviewLink('http://127.example.org', 'app.test')?.href).toBe(
      'http://127.example.org/',
    );
  });

  test('requires 500 continuous visible milliseconds before press, not release', () => {
    expect(canPressPreviewLink(null, 5000)).toBe(false);
    expect(canPressPreviewLink(100, 599)).toBe(false);
    expect(canPressPreviewLink(100, 600)).toBe(true);
    expect(canPressPreviewLink(599, 600)).toBe(false);
  });

  test.each([null, 'link', {}, { okPreviewLink: 123 }, { okPreviewHeight: 100 }])(
    'ignores non-link messages %j',
    (data) => {
      expect(parsePreviewLinkMessage(data)).toBeNull();
    },
  );
});

describe('preview link bootstrap', () => {
  test.each([
    ['#here', false],
    ['https://app.test/frame#here', false],
    ['https://app.test/frame?other#here', true],
    ['https://external.test/', true],
    ['../relative', true],
    ['javascript:void(0)', true],
    ['https://[#bad', true],
  ] as const)('handles %s before default navigation', (href, intercepted) => {
    const baseURI = 'https://app.test/frame';
    const postMessage = vi.fn();
    const addEventListener = vi.fn();
    const script = buildPreviewIframeHeader('light').match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!script) throw new Error('Missing bootstrap');
    new Function('document', 'parent', 'location', 'addEventListener', script)(
      { baseURI, readyState: 'loading', documentElement: {}, addEventListener },
      { postMessage },
      { href: baseURI },
      vi.fn(),
    );
    const click = addEventListener.mock.calls.find(([name]) => name === 'click');
    expect(click?.[2]).toBe(true);
    const preventDefault = vi.fn();
    const anchor = {
      localName: 'a',
      hasAttribute: (key: string) => key === 'xlink:href',
      getAttribute: (key: string) => (key === 'xlink:href' ? href : null),
    };
    click?.[1]({ composedPath: () => [{ localName: 'path' }, anchor], preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(intercepted ? 1 : 0);
    expect(postMessage).toHaveBeenCalledTimes(intercepted ? 1 : 0);
    if (intercepted) expect(parsePreviewLinkMessage(postMessage.mock.calls[0]?.[0])).toBe(href);
  });
});
