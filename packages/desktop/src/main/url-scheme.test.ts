import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { appRevealUrl } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  type AppLink,
  admitCloudDeepLink,
  parseAppLink,
  parseOpenKnowledgeFileUrl,
  parseOpenKnowledgeUrl,
  parseScreenUrl,
  registerProtocolHandler,
} from './url-scheme.ts';

describe('parseOpenKnowledgeUrl — valid inputs', () => {
  test('a thread link names the chat to open in its brain', () => {
    expect(
      parseOpenKnowledgeUrl(
        'openknowledge-cloud://open?project=%2Fabs%2Fpath&thread=t-1',
        'openknowledge-cloud',
        { cloudProjects: true },
      ),
    ).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: null,
      threadId: 't-1',
    });
    expect(
      parseOpenKnowledgeUrl(
        'openknowledge-cloud://open?project=%2Fabs&thread=..%2Fx',
        'openknowledge-cloud',
        { cloudProjects: true },
      ),
    ).toBeNull();
  });

  test('a link that names its brain under the new field opens it as the earlier field does', () => {
    const open = (query: string) =>
      parseOpenKnowledgeUrl(`openknowledge-cloud://open?${query}`, 'openknowledge-cloud', {
        cloudProjects: true,
      });
    const expected = {
      host: 'open',
      project: resolve('/abs/path'),
      target: null,
      threadId: 't-1',
    };
    expect(open('brain=%2Fabs%2Fpath&thread=t-1')).toEqual(expected);
    expect(open('project=%2Fabs%2Fpath&thread=t-1')).toEqual(expected);
    expect(open('brain=%2Fabs%2Fpath&project=%2Fabs%2Fpath&thread=t-1')).toEqual(expected);
    expect(open('brain=%2Fabs%2Fpath&project=%2Fother&thread=t-1')).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?brain=%2Fabs%2Fpath&path=foo.md')).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: { kind: 'doc', path: 'foo.md' },
    });
  });

  test('a folder sync link names the brain whose folder sync status to show, and nothing else with it', () => {
    const cloud = (query: string) =>
      parseOpenKnowledgeUrl(`openknowledge-cloud://open?${query}`, 'openknowledge-cloud', {
        cloudProjects: true,
      });
    expect(cloud('project=%2Fabs%2Fpath&show=folder-sync')).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: null,
      folderSync: true,
    });
    expect(cloud('project=%2Fabs%2Fpath&show=folder-sync&thread=t-1')).toBeNull();
    expect(cloud('project=%2Fabs%2Fpath&show=folder-sync&path=foo.md')).toBeNull();
    expect(cloud('project=%2Fabs%2Fpath&show=other')).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: null,
    });
    expect(
      parseOpenKnowledgeUrl(
        'openknowledge://open?project=%2Fabs%2Fpath&path=foo.md&show=folder-sync',
      ),
    ).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: { kind: 'doc', path: 'foo.md' },
    });
  });

  test('Stable and Beta ignore a thread parameter and open the page', () => {
    for (const thread of ['t-1', '..%2Fx']) {
      expect(
        parseOpenKnowledgeUrl(
          `openknowledge://open?project=%2Fabs%2Fpath&path=foo.md&thread=${thread}`,
        ),
      ).toEqual({
        host: 'open',
        project: resolve('/abs/path'),
        target: { kind: 'doc', path: 'foo.md' },
      });
    }
  });

  test('a page link names the page by its file path, extension and all', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs/path&path=guides%2Fsetup.md'),
    ).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: { kind: 'doc', path: 'guides/setup.md' },
    });
  });

  test('a page link keeps the .mdx of a page that shares its stem with a .md page', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs/path&path=foo.mdx')).toEqual({
      host: 'open',
      project: resolve('/abs/path'),
      target: { kind: 'doc', path: 'foo.mdx' },
    });
  });

  test('a page link that names the page under doc is refused, with or without an extension', () => {
    for (const query of [
      'doc=guides%2Fsetup',
      'doc=guides%2Fsetup.md',
      'doc=guides%2Fsetup.md&path=guides%2Fsetup.md',
    ]) {
      expect(parseOpenKnowledgeUrl(`openknowledge://open?project=/abs/path&${query}`)).toBeNull();
      expect(
        parseOpenKnowledgeUrl(
          `openknowledge-cloud://open?project=%2Fabs%2Fpath&${query}`,
          'openknowledge-cloud',
          { cloudProjects: true },
        ),
      ).toBeNull();
    }
  });

  test('url-decodes brain + path before validation', () => {
    const result = parseOpenKnowledgeUrl(
      'openknowledge://open?project=%2Fabs%2Fmy%20path&path=foo%20bar.md',
    );
    expect(result).toEqual({
      host: 'open',
      project: resolve('/abs/my path'),
      target: { kind: 'doc', path: 'foo bar.md' },
    });
  });

  test('parses a folder= deep link as a folder target', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&folder=specs%2Ffoo')).toEqual({
      host: 'open',
      project: resolve('/abs'),
      target: { kind: 'folder', folder: 'specs/foo' },
    });
  });

  test('rejects when BOTH path and folder are present (ambiguous)', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=a.md&folder=b'),
    ).toBeNull();
  });

  test('rejects when NEITHER path nor folder is present', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs')).toBeNull();
  });

  test('rejects an empty path or folder', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=')).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&folder=')).toBeNull();
  });

  test('applies the same traversal defense to folder= as path=', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=a%2F..%2Fb.md'),
    ).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=%2Fabs.md')).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&folder=a%2F..%2Fb')).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&folder=%2Fabs')).toBeNull();
  });

  test('accepts a flat path', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=a_b-c.md')?.target,
    ).toEqual({ kind: 'doc', path: 'a_b-c.md' });
  });

  test('accepts a deeply nested path', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=deep%2Fnested%2Fpath%2Fhere.md')
        ?.target,
    ).toEqual({ kind: 'doc', path: 'deep/nested/path/here.md' });
  });

  test('accepts unicode in a nested path', () => {
    expect(
      parseOpenKnowledgeUrl(
        'openknowledge://open?project=/abs&path=notes%2F%E6%97%A5%E6%9C%AC%E8%AA%9E.md',
      )?.target,
    ).toEqual({ kind: 'doc', path: 'notes/日本語.md' });
  });
});

describe('parseOpenKnowledgeUrl — Cloud app brain links', () => {
  const earlierAddress =
    'https://app.openknowledge.com/projects/1cbe628a-1f8f-40f8-b20b-c8ab656f3066';
  const brain = earlierAddress.replace('/projects/', '/brains/');
  const link = (query: string) =>
    `openknowledge-cloud://open?project=${encodeURIComponent(earlierAddress)}${query}`;
  const cloud = { cloudProjects: true };

  test('accepts a Cloud brain URL with a page, a folder, or nothing, keyed by its /brains/ address', () => {
    expect(parseOpenKnowledgeUrl(link('&path=notes%2Fa.md'), 'openknowledge-cloud', cloud)).toEqual(
      {
        host: 'open',
        project: brain,
        target: { kind: 'doc', path: 'notes/a.md' },
      },
    );
    expect(parseOpenKnowledgeUrl(link('&folder=notes'), 'openknowledge-cloud', cloud)).toEqual({
      host: 'open',
      project: brain,
      target: { kind: 'folder', folder: 'notes' },
    });
    expect(parseOpenKnowledgeUrl(link(''), 'openknowledge-cloud', cloud)).toEqual({
      host: 'open',
      project: brain,
      target: null,
    });
  });

  test('stable links still require a folder path and a page', () => {
    expect(parseOpenKnowledgeUrl(link('&path=a.md'), 'openknowledge-cloud')).toBeNull();
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs')).toBeNull();
  });

  test('rejects Cloud URLs that are not a bare brain address, and traversal in the page', () => {
    for (const bad of [
      'https://app.openknowledge.com/other/1',
      'https://user:pw@app.openknowledge.com/projects/1',
      'file:///projects/1',
      'javascript:alert(1)',
    ]) {
      expect(
        parseOpenKnowledgeUrl(
          `openknowledge-cloud://open?project=${encodeURIComponent(bad)}&path=a.md`,
          'openknowledge-cloud',
          cloud,
        ),
      ).toBeNull();
    }
    expect(parseOpenKnowledgeUrl(link('&path=..%2Fx.md'), 'openknowledge-cloud', cloud)).toBeNull();
  });

  test('accepts only what parseCloudBrainUrl accepts, keyed by the normalized brain URL', () => {
    const parse = (brainUrl: string) =>
      parseOpenKnowledgeUrl(
        `openknowledge-cloud://open?project=${encodeURIComponent(brainUrl)}`,
        'openknowledge-cloud',
        cloud,
      );
    expect(parse('http://evil.example/projects/1cbe628a-1f8f-40f8-b20b-c8ab656f3066')).toBeNull();
  });
});

describe('admitCloudDeepLink', () => {
  const brainUrl = 'https://app.openknowledge.com/projects/1cbe628a-1f8f-40f8-b20b-c8ab656f3066';
  const configured = 'https://app.openknowledge.com';

  test('refuses an origin other than the configured one', () => {
    expect(
      admitCloudDeepLink(
        'https://evil.example/projects/1cbe628a-1f8f-40f8-b20b-c8ab656f3066',
        configured,
      ),
    ).toBeNull();
    expect(admitCloudDeepLink(brainUrl, undefined)).toBeNull();
  });
});

describe('parseOpenKnowledgeUrl — protocol + host validation', () => {
  test('accepts only the active variant scheme when one is supplied', () => {
    const betaUrl = 'openknowledge-beta://open?project=/abs/path&path=foo.md';
    expect(parseOpenKnowledgeUrl(betaUrl, 'openknowledge-beta')).toMatchObject({
      host: 'open',
      project: resolve('/abs/path'),
      target: { kind: 'doc', path: 'foo.md' },
    });
    expect(parseOpenKnowledgeUrl(betaUrl)).toBeNull();
  });

  test('rejects non-openknowledge protocol', () => {
    expect(parseOpenKnowledgeUrl('https://open?project=/abs/path&path=foo.md')).toBeNull();
  });

  test('rejects unknown host (host !== "open")', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://delete?project=/abs/path&path=foo.md'),
    ).toBeNull();
  });

  test('rejects empty host', () => {
    expect(parseOpenKnowledgeUrl('openknowledge:?project=/abs&path=x')).toBeNull();
  });

  test('rejects obviously malformed URL', () => {
    expect(parseOpenKnowledgeUrl('not a url')).toBeNull();
  });

  test('rejects empty string', () => {
    expect(parseOpenKnowledgeUrl('')).toBeNull();
  });
});

describe('parseOpenKnowledgeUrl — required params', () => {
  test('rejects missing brain', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?path=foo.md')).toBeNull();
  });

  test('rejects missing path', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs/path')).toBeNull();
  });

  test('rejects empty brain', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=&path=foo.md')).toBeNull();
  });

  test('rejects empty path', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=')).toBeNull();
  });
});

describe('parseOpenKnowledgeUrl — null-byte defense', () => {
  test.each([9, 10, 13])('rejects NUL escapes normalized across ASCII %i', (codePoint) => {
    const splitNulEscape = `%${String.fromCharCode(codePoint)}00`;
    const brain = encodeURIComponent(resolve(tmpdir(), 'safe-project'));
    const file = encodeURIComponent(resolve(tmpdir(), 'safe-file'));
    for (const kind of ['path', 'folder']) {
      expect(
        parseOpenKnowledgeUrl(`openknowledge://open?project=${brain}&${kind}=x${splitNulEscape}`),
      ).toBeNull();
    }
    expect(
      parseOpenKnowledgeUrl(`openknowledge://open?project=${brain}${splitNulEscape}&path=x.md`),
    ).toBeNull();
    expect(
      parseOpenKnowledgeFileUrl(`openknowledge://open?file=${file}${splitNulEscape}.md`),
    ).toBeNull();
  });

  test('rejects literal null byte in raw input', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs\x00&path=x.md')).toBeNull();
  });

  test('rejects %00 in brain', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=%00/safe/proj&path=x.md'),
    ).toBeNull();
  });

  test('rejects %00 in path', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=x%00.md')).toBeNull();
  });

  test('rejects encoded NUL inside an otherwise absolute brain', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs/safe%00/proj&path=x.md'),
    ).toBeNull();
  });

  test('rejects encoded NUL in folder', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&folder=x%00')).toBeNull();
  });
});

describe('single-encoded links', () => {
  test.each(['100% complete', 'literal%20name', 'literal%00name', '日本語 café'])(
    'preserves brain and page path names containing %s',
    (name) => {
      const brain = resolve(tmpdir(), 'open-knowledge-links', name);
      const target = `notes/${name}.md`;
      const url = `openknowledge://open?project=${encodeURIComponent(brain)}&path=${encodeURIComponent(target)}`;
      expect(parseOpenKnowledgeUrl(url)).toEqual({
        host: 'open',
        project: brain,
        target: { kind: 'doc', path: target },
      });
    },
  );

  test.each(['100% complete', 'literal%20name', 'literal%00name', '日本語 café'])(
    'preserves brain and folder names containing %s',
    (name) => {
      const brain = resolve(tmpdir(), 'open-knowledge-links', name);
      const target = `notes/${name}`;
      const url = `openknowledge://open?project=${encodeURIComponent(brain)}&folder=${encodeURIComponent(target)}`;
      expect(parseOpenKnowledgeUrl(url)).toEqual({
        host: 'open',
        project: brain,
        target: { kind: 'folder', folder: target },
      });
    },
  );
});

describe('parseOpenKnowledgeUrl — path-traversal defense', () => {
  test('rejects literal ../ in brain', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs/../etc/passwd&path=x.md'),
    ).toBeNull();
  });

  test('rejects ../../ in brain', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=../../etc/passwd&path=x.md'),
    ).toBeNull();
  });

  test('rejects URL-encoded %2e%2e path traversal', () => {
    expect(
      parseOpenKnowledgeUrl(
        'openknowledge://open?project=%2e%2e%2f%2e%2e%2fetc%2fpasswd&path=x.md',
      ),
    ).toBeNull();
  });

  test('rejects relative brain path', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=relative/path&path=x.md'),
    ).toBeNull();
  });

  test('rejects ".." as literal path', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=..')).toBeNull();
  });

  test('rejects ".." segment inside nested path (`a/../b`)', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=a%2F..%2Fb')).toBeNull();
  });

  test('rejects ".." at start of nested path (`../foo`)', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=..%2Ffoo.md')).toBeNull();
  });

  test('rejects ".." at end of nested path (`foo/..`)', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=foo%2F..')).toBeNull();
  });

  test('rejects leading slash in path (absolute-path shape)', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=%2Ffoo.md')).toBeNull();
  });

  test('rejects backslash in path (Windows-style separator)', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=sub\\foo.md')).toBeNull();
  });

  test('rejects URL-encoded backslash in nested path', () => {
    expect(parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=a%5Cb')).toBeNull();
  });

  test('rejects URL-encoded ../ prefix in path', () => {
    expect(
      parseOpenKnowledgeUrl('openknowledge://open?project=/abs&path=%2e%2e%2ffoo.md'),
    ).toBeNull();
  });
});

describe('parseOpenKnowledgeUrl — MCP producer/consumer round-trip', () => {
  function buildProducerUrl(brain: string, path: string): string {
    return `openknowledge://open?project=${encodeURIComponent(brain)}&path=${encodeURIComponent(path)}`;
  }

  test.each([
    'README.md',
    'notes/meeting.md',
    'docs/a.mdx',
    'deeply/nested/path/here.md',
    'with spaces/in name.md',
    'unicode/日本語.md',
    'punct/foo - bar.md',
    'beta.md.md',
  ])('round-trips producer path: %s', (path: string) => {
    const url = buildProducerUrl('/abs/project', path);
    expect(parseOpenKnowledgeUrl(url)).toEqual({
      host: 'open',
      project: resolve('/abs/project'),
      target: { kind: 'doc', path },
    });
  });

  test('producer-shape traversal attempts still rejected', () => {
    expect(parseOpenKnowledgeUrl(buildProducerUrl('/abs', 'a/../b'))).toBeNull();
    expect(parseOpenKnowledgeUrl(buildProducerUrl('/abs', '../escape'))).toBeNull();
    expect(parseOpenKnowledgeUrl(buildProducerUrl('/abs', '/absolute'))).toBeNull();
  });
});

describe('parseScreenUrl', () => {
  test('parses the settings screen', () => {
    expect(parseScreenUrl('openknowledge://screen?name=settings')).toEqual({
      host: 'screen',
      name: 'settings',
    });
  });

  test('parses the Cloud app settings link the menu bar sends, in the Cloud scheme only', () => {
    expect(
      parseScreenUrl('openknowledge-cloud://screen?name=settings', 'openknowledge-cloud'),
    ).toEqual({ host: 'screen', name: 'settings' });
    expect(parseScreenUrl('openknowledge-cloud://screen?name=settings')).toBeNull();
  });

  test('parses the background-process and agent-connections settings sections the icon menus send, and ignores any other section', () => {
    expect(
      parseScreenUrl(
        'openknowledge-cloud://screen?name=settings&section=background-process',
        'openknowledge-cloud',
      ),
    ).toEqual({ host: 'screen', name: 'settings', section: 'background-process' });
    expect(
      parseScreenUrl(
        'openknowledge-cloud://screen?name=settings&section=agent-connections',
        'openknowledge-cloud',
      ),
    ).toEqual({ host: 'screen', name: 'settings', section: 'agent-connections' });
    expect(parseScreenUrl('openknowledge://screen?name=settings&section=plugins')).toEqual({
      host: 'screen',
      name: 'settings',
    });
    expect(parseScreenUrl('openknowledge://screen?name=settings&section=account')).toEqual({
      host: 'screen',
      name: 'settings',
    });
  });

  test('URL-decodes the name param', () => {
    expect(parseScreenUrl('openknowledge://screen?name=%73ettings')).toEqual({
      host: 'screen',
      name: 'settings',
    });
  });

  test('does not reinterpret a literal escape as a screen name', () => {
    expect(parseScreenUrl('openknowledge://screen?name=%2573ettings')).toBeNull();
  });

  test('returns null for an unknown screen name', () => {
    expect(parseScreenUrl('openknowledge://screen?name=admin')).toBeNull();
    expect(parseScreenUrl('openknowledge://screen?name=')).toBeNull();
  });

  test('returns null when the name param is missing', () => {
    expect(parseScreenUrl('openknowledge://screen')).toBeNull();
  });

  test('returns null for the wrong host', () => {
    expect(parseScreenUrl('openknowledge://open?name=settings')).toBeNull();
    expect(parseScreenUrl('openknowledge://share?name=settings')).toBeNull();
  });

  test('returns null for the wrong protocol', () => {
    expect(parseScreenUrl('https://screen?name=settings')).toBeNull();
  });

  test('returns null for malformed / empty input', () => {
    expect(parseScreenUrl('not a url')).toBeNull();
    expect(parseScreenUrl('')).toBeNull();
  });

  test('returns null for null-byte smuggle attempts', () => {
    expect(parseScreenUrl('openknowledge://screen?name=sett\x00ings')).toBeNull();
    expect(parseScreenUrl('openknowledge://screen?name=settings%00')).toBeNull();
    expect(parseScreenUrl('openknowledge://screen?name=settings%2500')).toBeNull();
  });
});

describe('app reveal link', () => {
  test('brings the app forward only for the scheme of this app', () => {
    const url = appRevealUrl('openknowledge-beta');
    expect(parseAppLink(url, 'openknowledge-beta')).toEqual({ kind: 'reveal' });
    expect(parseAppLink(url, 'openknowledge')).toBeNull();
  });
});

describe('agents sign-in link', () => {
  test('starts the agent sign-in and opens nothing else', () => {
    const routed: AppLink[] = [];
    const control = registerProtocolHandler({
      app: {
        on: () => {},
        whenReady: () => new Promise<void>(() => {}),
        isPackaged: true,
        setAsDefaultProtocolClient: () => true,
        removeAsDefaultProtocolClient: () => true,
      },
      routeLink: (link) => {
        routed.push(link);
      },
      protocolScheme: 'openknowledge-beta',
    });
    control.routeUrl('openknowledge-beta://agents-sign-in');
    control.routeUrl('openknowledge://agents-sign-in');
    control.drainQueuedUrls();
    expect(routed).toEqual([{ kind: 'agent-sign-in' }]);
  });
});
