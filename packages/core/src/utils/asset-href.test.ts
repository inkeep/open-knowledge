import { afterEach, describe, expect, test } from 'vitest';
import { parseCloudBrainId, parseCloudServer } from '../names/references.ts';
import { resourceIdFromUuid } from '../resource-id-format.ts';
import {
  assetFetchHref,
  assetHref,
  assetHrefAt,
  assetVersionHref,
  assetVersionHrefAt,
  attachmentAssetHref,
  brainPathPrefix,
  cloudBrainPath,
  installBrainOriginSource,
  installCloudBrainPathSource,
  isAssetRequestPath,
  isShownBrainAssetHref,
  mapSrcsetUrls,
  namedAttachmentAssetHref,
  parseAssetPathRequest,
  resolveCloudAssetBrainPath,
  toDesktopAssetHref,
  versionedAssetHref,
} from './asset-href.ts';

const g = globalThis as { window?: unknown };

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

const LEAF_SHA = 'cd'.repeat(32);

const MINTED_ASSET = 'ast_01jcx3r7m8e9fq2v5w6yz0abcd';
const MINTED_VERSION = 'aver_01jcx3r7m8e9fq2v5w6yz0abce';

function desktopWindow(brainOrigin: string) {
  installBrainOriginSource(() => brainOrigin);
  return { okDesktop: {} };
}

function browserWindow(pathname: string) {
  return { location: { pathname } };
}

afterEach(() => {
  delete g.window;
  installBrainOriginSource(() => null);
  installCloudBrainPathSource(() => null);
});

describe('brainPathPrefix', () => {
  test('an alias segment longer than the front door admits is not a project path', () => {
    const tooLong = 'a'.repeat(64);
    const longest = 'a'.repeat(63);
    expect(brainPathPrefix(`/${tooLong}/handbook`)).toBeNull();
    expect(brainPathPrefix(`/acme/${tooLong}`)).toBeNull();
    expect(brainPathPrefix(`/${longest}/handbook`)).toBe(`/${longest}/handbook`);
  });

  test('a canonical brain pathname keeps the root it was opened under', () => {
    expect(brainPathPrefix(`/brains/${BRAIN_ID}`)).toBe(`/brains/${BRAIN_ID}`);
    expect(brainPathPrefix(`/brains/${BRAIN_ID}/notes/a`)).toBe(`/brains/${BRAIN_ID}`);
    expect(brainPathPrefix(`/projects/${BRAIN_ID}/notes/a`)).toBe(`/projects/${BRAIN_ID}`);
  });

  test('canonical project pathname, with and without a trailing slash', () => {
    expect(brainPathPrefix(`/projects/${BRAIN_ID}`)).toBe(`/projects/${BRAIN_ID}`);
    expect(brainPathPrefix(`/projects/${BRAIN_ID}/`)).toBe(`/projects/${BRAIN_ID}`);
    expect(brainPathPrefix(`/projects/${BRAIN_ID}/login`)).toBe(`/projects/${BRAIN_ID}`);
  });

  test('alias pathname, with and without a trailing slash', () => {
    expect(brainPathPrefix('/acme/handbook')).toBe('/acme/handbook');
    expect(brainPathPrefix('/acme/handbook/')).toBe('/acme/handbook');
    expect(brainPathPrefix('/acme-inc/my-handbook/api/documents')).toBe('/acme-inc/my-handbook');
  });

  test('a brain on this computer is a project path under either form of its id', () => {
    const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const prefixed = resourceIdFromUuid('brain', uuid);
    for (const id of [uuid, prefixed]) {
      expect(brainPathPrefix(`/this-device/${id}`)).toBe(`/this-device/${id}`);
      expect(brainPathPrefix(`/this-device/${id}/`)).toBe(`/this-device/${id}`);
      expect(brainPathPrefix(`/this-device/${id}/~/settings/preferences`)).toBe(
        `/this-device/${id}`,
      );
    }
    expect(brainPathPrefix('/this-device/')).toBeNull();
  });

  test('a pathname that carries no project is null', () => {
    expect(brainPathPrefix('/')).toBeNull();
    expect(brainPathPrefix('')).toBeNull();
    expect(brainPathPrefix('/acme')).toBeNull();
    expect(brainPathPrefix('/projects')).toBeNull();
    expect(brainPathPrefix('/Users/andrew/repo/dist/index.html')).toBeNull();
  });
});

describe('cloudBrainPath', () => {
  test('a browser page under a project pathname is a cloud host', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}/`);
    expect(cloudBrainPath()).toBe(`/projects/${BRAIN_ID}`);
  });

  test('a desktop cloud window reads its project path out of apiOrigin', () => {
    g.window = desktopWindow(`https://cloud.example.com/projects/${BRAIN_ID}`);
    expect(cloudBrainPath()).toBe(`/projects/${BRAIN_ID}`);
  });

  test('a desktop LOCAL window sets apiOrigin to a bare origin and is not a cloud host', () => {
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(cloudBrainPath()).toBeNull();
  });

  test('a local browser page is not a cloud host', () => {
    g.window = browserWindow('/');
    expect(cloudBrainPath()).toBeNull();
  });

  test('no window at all is not a cloud host', () => {
    expect(cloudBrainPath()).toBeNull();
  });
});

describe('toDesktopAssetHref', () => {
  test('apiOrigin wins over the page pathname so a desktop window keeps its origin', () => {
    g.window = {
      ...desktopWindow('http://127.0.0.1:52001'),
      ...browserWindow(`/projects/${BRAIN_ID}`),
    };
    expect(toDesktopAssetHref('/assets/x.png')).toBe('http://127.0.0.1:52001/assets/x.png');
  });

  test('a local browser page keeps a src on its own path', () => {
    g.window = browserWindow('/');
    expect(toDesktopAssetHref('/assets/x.png')).toBe('/assets/x.png');
  });

  test('prefixes apiOrigin onto a server-absolute src when window.okDesktop is present', () => {
    g.window = desktopWindow('http://localhost:12345');
    expect(toDesktopAssetHref('/assets/x.png')).toBe('http://localhost:12345/assets/x.png');
  });

  test('a content-hash leaf keeps its path under the project prefix on a cloud browser page', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}/`);
    expect(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.png`)).toBe(
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.png`,
    );
  });

  test('a content-hash leaf keeps its path under the alias project prefix', () => {
    g.window = browserWindow('/acme/handbook');
    expect(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.png`)).toBe(
      `/acme/handbook/assets/sha256-${LEAF_SHA}.png`,
    );
  });

  test('a content-hash leaf with a fragment or a query keeps its path on a cloud host', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.pdf#page=3`)).toBe(
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.pdf#page=3`,
    );
    expect(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.png?x=1`)).toBe(
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.png?x=1`,
    );
  });

  test.each([
    `/assets/sha256-${LEAF_SHA}./../notes/q3.png`,
    `/assets/sha256-${LEAF_SHA}./../../api/documents`,
    `/assets/sha256-${LEAF_SHA}.png/notes/q3.png`,
  ])(
    'a src that only begins like a content-hash leaf, %s, is addressed by query on a cloud host',
    (src) => {
      g.window = browserWindow(`/projects/${BRAIN_ID}`);
      expect(toDesktopAssetHref(src)).toBe(
        `/v1/brains/${BRAIN_ID}/assets/download?path=${encodeURIComponent(src)}`,
      );
    },
  );

  test('a document asset src on a cloud host is addressed by query, keeping the name out of the path', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref('/notes/passport.png')).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fnotes%2Fpassport.png`,
    );
    g.window = browserWindow('/acme/handbook');
    expect(toDesktopAssetHref('/assets/passport.png')).toBe(
      '/v1/workspaces/acme/brains/handbook/assets/download?path=%2Fassets%2Fpassport.png',
    );
  });

  test('a cloud desktop window addresses a document asset src by query on its apiOrigin', () => {
    g.window = desktopWindow(`https://cloud.example.com/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref('/notes/passport.png')).toBe(
      `https://cloud.example.com/v1/brains/${BRAIN_ID}/assets/download?path=%2Fnotes%2Fpassport.png`,
    );
  });

  test('a percent-encoded src is decoded once so the query names the same record', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref('/notes/beach%20sunset.png')).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fnotes%2Fbeach%20sunset.png`,
    );
    expect(toDesktopAssetHref('/notes/beach sunset.png')).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fnotes%2Fbeach%20sunset.png`,
    );
  });

  test('a src holding a bare percent sign is kept raw so the query still names the file', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    const href = toDesktopAssetHref('/notes/100%.png');
    expect(href).toBe(`/v1/brains/${BRAIN_ID}/assets/download?path=%2Fnotes%2F100%25.png`);
    expect(new URL(href, 'https://cloud.example.com').searchParams.get('path')).toBe(
      '/notes/100%.png',
    );
  });

  test('a fragment stays a fragment and an existing query rides beside the path parameter', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref('/docs/spec.pdf#page=3')).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fdocs%2Fspec.pdf#page=3`,
    );
  });

  test.each(['download=1', 'download=%31'])(
    'a file source authored to be saved with %s asks the download route for an attachment and keeps its name and fragment',
    (option) => {
      g.window = browserWindow(`/projects/${BRAIN_ID}`);
      const href = toDesktopAssetHref(`/docs/spec.pdf?${option}&filename=Spec%20v2.pdf#page=3`);
      expect(href).toBe(
        `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fdocs%2Fspec.pdf&disposition=attachment&filename=Spec%20v2.pdf#page=3`,
      );
      const url = new URL(href, 'https://cloud.example.com');
      expect({
        disposition: url.searchParams.get('disposition'),
        filename: url.searchParams.get('filename'),
        download: url.searchParams.get('download'),
      }).toEqual({ disposition: 'attachment', filename: 'Spec v2.pdf', download: null });
    },
  );

  test('a version or file a document src selects on its own is dropped on a cloud host, so the request selects bytes only by its path and the listing’s version', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    const authored = `"sha256-${'aa'.repeat(32)}"`;
    const listed = `"sha256-${'bb'.repeat(32)}"`;

    const href = toDesktopAssetHref(
      `/img/chart.png?v=${encodeURIComponent(authored)}&etag=${encodeURIComponent(authored)}&assetId=asset-other&version=v1&download=1#page=2`,
    );
    const requested = new URL(versionedAssetHref(href, listed), 'http://localhost');

    expect(href).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fimg%2Fchart.png&disposition=attachment#page=2`,
    );
    expect({
      path: requested.searchParams.get('path'),
      versions: requested.searchParams.getAll('etag'),
      legacyVersions: requested.searchParams.getAll('v'),
      assetIds: requested.searchParams.getAll('assetId'),
      fileVersions: requested.searchParams.getAll('version'),
      disposition: requested.searchParams.get('disposition'),
      hash: requested.hash,
    }).toEqual({
      path: '/img/chart.png',
      versions: [listed],
      legacyVersions: [],
      assetIds: [],
      fileVersions: [],
      disposition: 'attachment',
      hash: '#page=2',
    });
  });

  test.each(['api', 'mcp', 'auth', 'collab', '-'])(
    'a document src in a top-level %s folder on a cloud host is addressed by query, not routed as a project path',
    (folder) => {
      g.window = browserWindow(`/projects/${BRAIN_ID}`);
      expect(toDesktopAssetHref(`/${folder}/rate-limits.png`)).toBe(
        `/v1/brains/${BRAIN_ID}/assets/download?path=%2F${encodeURIComponent(folder)}%2Frate-limits.png`,
      );
    },
  );

  test('a document src in an api folder keeps its fragment and query beside the path parameter', () => {
    g.window = browserWindow('/acme/handbook');
    expect(toDesktopAssetHref('/api/spec.pdf#page=2')).toBe(
      '/v1/workspaces/acme/brains/handbook/assets/download?path=%2Fapi%2Fspec.pdf#page=2',
    );
    expect(toDesktopAssetHref('/api/spec.pdf?download=1')).toBe(
      '/v1/workspaces/acme/brains/handbook/assets/download?path=%2Fapi%2Fspec.pdf&disposition=attachment',
    );
  });

  test('a document src in an api folder stays on its path on a local desktop window', () => {
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(toDesktopAssetHref('/api/rate-limits.png')).toBe(
      'http://127.0.0.1:52001/api/rate-limits.png',
    );
  });

  test('a local desktop window keeps a document asset src on its path', () => {
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(toDesktopAssetHref('/notes/passport.png')).toBe(
      'http://127.0.0.1:52001/notes/passport.png',
    );
  });

  test('identity when window.okDesktop is absent', () => {
    expect(toDesktopAssetHref('/assets/x.png')).toBe('/assets/x.png');
  });

  test('identity when window exists but okDesktop is absent', () => {
    g.window = {};
    expect(toDesktopAssetHref('/assets/x.png')).toBe('/assets/x.png');
  });

  test('identity in a desktop window that shows no brain', () => {
    g.window = { okDesktop: {} };
    expect(toDesktopAssetHref('/assets/x.png')).toBe('/assets/x.png');
  });

  test('identity for non-server-absolute srcs even with okDesktop present', () => {
    g.window = desktopWindow('http://localhost:12345');
    expect(toDesktopAssetHref('https://example.com/x.png')).toBe('https://example.com/x.png');
    expect(toDesktopAssetHref('./x.png')).toBe('./x.png');
    expect(toDesktopAssetHref('')).toBe('');
  });

  test('identity for a non-server-absolute src on a cloud browser page', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref('https://example.com/x.png')).toBe('https://example.com/x.png');
    expect(toDesktopAssetHref('./x.png')).toBe('./x.png');
    expect(toDesktopAssetHref('')).toBe('');
  });

  const CLOUD = 'https://cloud.example.com';
  const cloudBrowserPage = () => {
    installCloudBrainPathSource(() => `/brains/${BRAIN_ID}`);
    return { location: { pathname: `/brains/${BRAIN_ID}`, origin: CLOUD } };
  };

  test.each(['brains', 'projects'])(
    'a link to the retired %s asset query route of the shown brain loads its file from the path download route on a cloud browser page',
    (root) => {
      g.window = cloudBrowserPage();
      expect(
        toDesktopAssetHref(`${CLOUD}/${root}/${BRAIN_ID}/api/asset?path=%2Fnotes%2Fphoto.png`),
      ).toBe(`/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fphoto.png`);
    },
  );

  test('a cloud desktop window loads a retired asset query link of its brain from the path download route', () => {
    g.window = desktopWindow(`${CLOUD}/projects/${BRAIN_ID}`);
    expect(toDesktopAssetHref(`${CLOUD}/brains/${BRAIN_ID}/api/asset?path=notes%2Fphoto.png`)).toBe(
      `${CLOUD}/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fphoto.png`,
    );
  });

  test('a retired asset query link keeps its fragment when it moves to the path download route', () => {
    g.window = cloudBrowserPage();
    expect(
      toDesktopAssetHref(`${CLOUD}/brains/${BRAIN_ID}/api/asset?path=docs%2Fa.pdf#page=3`),
    ).toBe(`/v1/brains/${BRAIN_ID}/assets/download?path=docs%2Fa.pdf#page=3`);
  });

  test.each([
    `https://other.example.com/brains/${BRAIN_ID}/api/asset?path=notes%2Fphoto.png`,
    `${CLOUD}/brains/3f2504e0-4f89-41d3-9a0c-0305e82c3301/api/asset?path=notes%2Fphoto.png`,
    `${CLOUD}/acme/handbook/api/asset?path=notes%2Fphoto.png`,
    `${CLOUD}/brains/${BRAIN_ID}/api/asset?path=notes%2Fphoto.png&v=sha256-aa`,
    `${CLOUD}/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fphoto.png`,
  ])(
    'leaves a link it cannot place in the shown brain as written on a cloud browser page: %s',
    (src) => {
      g.window = cloudBrowserPage();
      expect(toDesktopAssetHref(src)).toBe(src);
    },
  );

  test('leaves a retired asset query link as written on a page that shows no cloud brain', () => {
    const src = `${CLOUD}/brains/${BRAIN_ID}/api/asset?path=notes%2Fphoto.png`;
    g.window = { location: { pathname: '/', origin: CLOUD } };
    expect(toDesktopAssetHref(src)).toBe(src);
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(toDesktopAssetHref(src)).toBe(src);
  });
});

const HOSTS = [
  { host: 'a local browser page', show: () => undefined },
  { host: 'a local desktop window', show: () => desktopWindow('http://127.0.0.1:52001') },
  { host: 'a cloud browser page', show: () => browserWindow(`/projects/${BRAIN_ID}`) },
  {
    host: 'a cloud desktop window',
    show: () => desktopWindow(`https://cloud.example.com/projects/${BRAIN_ID}`),
  },
] as const;

const NAMES_WITH_UNSAFE_CHARACTERS = [
  'notes/invoice‮gpj.exe',
  'notes/tab\tand\nnewline.png',
  'notes/c1\u0085and del\u007f.png',
  'notes/isolate⁧x⁩.png',
];

const RAW_CONTROL_OR_BIDI = /[\p{Cc}\p{Bidi_Control}]/u;

function storedPathNamedBy(href: string): string {
  const url = new URL(href, 'https://host.example');
  return url.searchParams.get('path') ?? decodeURIComponent(url.pathname);
}

describe.each(HOSTS)('asset links built on $host', ({ show }) => {
  test.each(NAMES_WITH_UNSAFE_CHARACTERS)(
    'a document src %j is percent-encoded and still names the stored file',
    (name) => {
      g.window = show();
      const href = toDesktopAssetHref(`/${name}`);
      expect(href).not.toMatch(RAW_CONTROL_OR_BIDI);
      expect(storedPathNamedBy(href)).toBe(`/${name}`);
    },
  );

  test.each(NAMES_WITH_UNSAFE_CHARACTERS)(
    'a record path %j is percent-encoded and still names the stored file',
    (name) => {
      g.window = show();
      const href = assetHref(name);
      expect(href).not.toMatch(RAW_CONTROL_OR_BIDI);
      expect(storedPathNamedBy(href)).toBe(name);
    },
  );
});

const PATH_DOWNLOAD = 'assets/download';

describe('assetHref', () => {
  test.each([
    {
      host: 'a local server that names no brain',
      show: () => undefined,
      href: `/v1/brains/local/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a local desktop window that names no brain',
      show: () => desktopWindow('http://localhost:12345'),
      href: `http://localhost:12345/v1/brains/local/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a server named by origin and brain ID',
      show: () => {
        installBrainOriginSource(() => ({ origin: 'http://127.0.0.1:52001', brainId: 'brn_a' }));
        return { okDesktop: {} };
      },
      href: `http://127.0.0.1:52001/v1/brains/brn_a/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a page naming only its brain ID',
      show: () => {
        installBrainOriginSource(() => ({ origin: null, brainId: 'brn_a' }));
        return undefined;
      },
      href: `/v1/brains/brn_a/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a cloud browser page under brains',
      show: () => browserWindow(`/brains/${BRAIN_ID}/notes`),
      href: `/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a cloud browser page under projects',
      show: () => browserWindow(`/projects/${BRAIN_ID}`),
      href: `/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a cloud browser page under a workspace and brain alias',
      show: () => browserWindow('/acme/handbook/notes'),
      href: `/v1/workspaces/acme/brains/handbook/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
    {
      host: 'a cloud brain in the desktop shell',
      show: () => desktopWindow(`http://127.0.0.1:9000/projects/${BRAIN_ID}`),
      href: `http://127.0.0.1:9000/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=notes%2Fbeach%20sunset.png`,
    },
  ])(
    'a file on $host is read from the path download route of the shown brain',
    ({ show, href }) => {
      g.window = show();
      const built = assetHref('notes/beach sunset.png');
      expect(built).toBe(href);
      expect([...new URL(built, 'https://cloud.example.com').searchParams]).toEqual([
        ['path', 'notes/beach sunset.png'],
      ]);
    },
  );

  test('a record in an api folder is read by query on a cloud browser page', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(assetHref('api/rate-limits.png')).toBe(
      `/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=api%2Frate-limits.png`,
    );
    expect(assetHref('/notes/beach.png')).toBe(
      `/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=%2Fnotes%2Fbeach.png`,
    );
  });

  test('a path segment that could be read as a query or a fragment is escaped', () => {
    g.window = browserWindow('/acme/handbook');
    expect(assetHref('notes/a?b#c.png')).toBe(
      `/v1/workspaces/acme/brains/handbook/${PATH_DOWNLOAD}?path=notes%2Fa%3Fb%23c.png`,
    );
  });

  test('no folder or file name reaches the URL path on any Cloud host, nor in a path download link', () => {
    const named = (href: string) => ({
      href,
      pathname: new URL(href, 'https://cloud.example.com').pathname,
    });
    const unnamed = (href: string) => ({
      href,
      pathname: expect.not.stringMatching(/Clients|Acme|contract/),
    });
    for (const show of [
      () => browserWindow(`/brains/${BRAIN_ID}`),
      () => browserWindow('/acme/handbook'),
      () => desktopWindow(`https://cloud.example.com/brains/${BRAIN_ID}`),
    ]) {
      g.window = show();
      for (const href of [
        assetHref('Clients/Acme contract.pdf'),
        toDesktopAssetHref('/Clients/Acme contract.pdf'),
      ])
        expect(named(href)).toEqual(unnamed(href));
    }
    g.window = undefined;
    const pathDownload = assetHref('Clients/Acme contract.pdf');
    expect(named(pathDownload)).toEqual(unnamed(pathDownload));
  });
});

describe('assetHrefAt', () => {
  test.each([
    {
      base: 'a cloud brain base URL',
      at: { base: `https://cloud.example.com/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
      href: `https://cloud.example.com/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=photos%2Fmy%20caf%C3%A9%20%231.png`,
    },
    {
      base: 'an earlier cloud brain base URL with a trailing slash',
      at: { base: `https://cloud.example.com/projects/${BRAIN_ID}/`, brainId: BRAIN_ID },
      href: `https://cloud.example.com/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/${PATH_DOWNLOAD}?path=photos%2Fmy%20caf%C3%A9%20%231.png`,
    },
    {
      base: 'a local server origin',
      at: { base: 'http://127.0.0.1:52001', brainId: 'local' },
      href: `http://127.0.0.1:52001/v1/brains/local/${PATH_DOWNLOAD}?path=photos%2Fmy%20caf%C3%A9%20%231.png`,
    },
  ])('a file under $base is read from that brain’s path download route', ({ at, href }) => {
    const built = assetHrefAt(at, 'photos/my café #1.png');
    expect(built).toBe(href);
    expect([...new URL(built).searchParams]).toEqual([['path', 'photos/my café #1.png']]);
  });

  test('the address it is handed wins over the brain the page shows', () => {
    g.window = browserWindow('/acme/handbook');
    expect(assetHrefAt({ base: 'https://cloud.example.com', brainId: 'brn_a' }, 'a.png')).toBe(
      `https://cloud.example.com/v1/brains/brn_a/${PATH_DOWNLOAD}?path=a.png`,
    );
  });
});

describe('assetVersionHrefAt', () => {
  test.each([
    {
      base: 'a cloud brain base URL',
      at: { base: `https://cloud.example.com/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
      href: `https://cloud.example.com/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/ast_a1/versions/aver_v1/download`,
    },
    {
      base: 'an earlier cloud brain base URL with a trailing slash',
      at: { base: `https://cloud.example.com/projects/${BRAIN_ID}/`, brainId: BRAIN_ID },
      href: `https://cloud.example.com/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/ast_a1/versions/aver_v1/download`,
    },
  ])('a version under $base is read from that brain’s version download route', ({ at, href }) => {
    const built = assetVersionHrefAt(at, 'ast_a1', 'aver_v1');
    expect(built).toBe(href);
    expect(new URL(built).search).toBe('');
  });

  test('the asset and version IDs are encoded as path segments', () => {
    expect(
      assetVersionHrefAt({ base: 'https://cloud.example.com', brainId: 'brn_a' }, 'a/b?c', 'v#1'),
    ).toBe('https://cloud.example.com/v1/brains/brn_a/assets/a%2Fb%3Fc/versions/v%231/download');
  });

  test('the address it is handed wins over the brain the page shows', () => {
    g.window = browserWindow('/acme/handbook');
    expect(
      assetVersionHrefAt({ base: 'https://cloud.example.com', brainId: 'brn_a' }, 'ast_a', 'v1'),
    ).toBe('https://cloud.example.com/v1/brains/brn_a/assets/ast_a/versions/v1/download');
  });
});

describe('resolveCloudAssetBrainPath', () => {
  const server =
    parseCloudServer('https://cloud.example.com') ?? expect.unreachable('the server parses');
  const brainId = parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain ID parses');

  test('resolves the path download route of the shown brain', () => {
    expect(
      resolveCloudAssetBrainPath(
        `${server}/v1/brains/${brainId}/assets/download?path=%2Fnotes%2Fphoto.png`,
        server,
        brainId,
      ),
    ).toBe('notes/photo.png');
  });

  test('resolves a link the desktop shell built for the shown brain', () => {
    installBrainOriginSource(() => `${server}/brains/${brainId}`);
    g.window = { okDesktop: {} };
    expect(resolveCloudAssetBrainPath(assetHref('notes/photo.png'), server, brainId)).toBe(
      'notes/photo.png',
    );
    expect(
      resolveCloudAssetBrainPath(toDesktopAssetHref('/notes/photo.png'), server, brainId),
    ).toBe('notes/photo.png');
  });

  test.each(['brains', 'projects'])(
    'migrates a link to the retired %s asset query route of the shown brain on read',
    (root) => {
      expect(
        resolveCloudAssetBrainPath(
          `${server}/${root}/${brainId}/api/asset?path=%2Fnotes%2Fphoto.png`,
          server,
          brainId,
        ),
      ).toBe('notes/photo.png');
    },
  );

  test('keeps filename characters from the decoded asset query', () => {
    const path = 'notes/100%20 #1?.png';
    const encoded = encodeURIComponent(`/${path}`);
    for (const href of [
      `${server}/v1/brains/${brainId}/assets/download?path=${encoded}`,
      `${server}/brains/${brainId}/api/asset?path=${encoded}`,
    ])
      expect(resolveCloudAssetBrainPath(href, server, brainId)).toBe(path);
  });

  test('leaves an address for a particular version as written', () => {
    const version = encodeURIComponent(`"sha256-${'aa'.repeat(32)}"`);
    for (const href of [
      `${server}/v1/brains/${brainId}/assets/download?path=notes%2Fphoto.png&etag=${version}`,
      `${server}/brains/${brainId}/api/asset?path=notes%2Fphoto.png&v=${version}`,
    ])
      expect(resolveCloudAssetBrainPath(href, server, brainId)).toBeNull();
  });

  test.each([
    `https://other.example.com/v1/brains/${brainId}/assets/download?path=%2Fnotes%2Fphoto.png`,
    `${server}/v1/brains/3f2504e0-4f89-41d3-9a0c-0305e82c3301/assets/download?path=%2Fnotes%2Fphoto.png`,
    `${server}/v1/workspaces/acme/brains/handbook/assets/download?path=%2Fnotes%2Fphoto.png`,
    `${server}/brains/${brainId}/v1/brains/${brainId}/assets/download?path=%2Fnotes%2Fphoto.png`,
    `${server}/v1/brains/${brainId}/assets/lookup?path=%2Fnotes%2Fphoto.png`,
    `https://other.example.com/brains/${brainId}/api/asset?path=%2Fnotes%2Fphoto.png`,
    `${server}/brains/3f2504e0-4f89-41d3-9a0c-0305e82c3301/api/asset?path=%2Fnotes%2Fphoto.png`,
    `${server}/acme/handbook/api/asset?path=%2Fnotes%2Fphoto.png`,
    `${server}/brains/${brainId}/notes/photo.png`,
    `${server}/brains/${brainId}/api/documents?path=%2Fnotes%2Fphoto.png`,
  ])('leaves other absolute addresses as written: %s', (href) => {
    expect(resolveCloudAssetBrainPath(href, server, brainId)).toBeNull();
  });
});

describe('assetVersionHref', () => {
  const ASSET_ID = '0f8b6a52-3c41-4f4e-9d0e-6a2b5c7d8e9f';
  const VERSION_ID = '9f'.repeat(16);

  const DOWNLOAD = `assets/${ASSET_ID}/versions/${VERSION_ID}/download`;

  test.each([
    {
      host: 'a cloud browser page under brains',
      show: () => browserWindow(`/brains/${BRAIN_ID}/notes`),
      href: `/v1/brains/${BRAIN_ID}/${DOWNLOAD}`,
    },
    {
      host: 'a cloud browser page under projects',
      show: () => browserWindow(`/projects/${BRAIN_ID}`),
      href: `/v1/brains/${BRAIN_ID}/${DOWNLOAD}`,
    },
    {
      host: 'a cloud browser page under a workspace and brain alias',
      show: () => browserWindow('/acme/handbook/notes'),
      href: `/v1/workspaces/acme/brains/handbook/${DOWNLOAD}`,
    },
    {
      host: 'a cloud brain in the desktop shell',
      show: () => desktopWindow(`http://127.0.0.1:9000/projects/${BRAIN_ID}`),
      href: `http://127.0.0.1:9000/v1/brains/${BRAIN_ID}/${DOWNLOAD}`,
    },
    {
      host: 'a cloud brain the shell names by its brain path',
      show: () => {
        installCloudBrainPathSource(() => `/brains/${BRAIN_ID}`);
        return browserWindow('/acme/handbook/notes');
      },
      href: `/v1/brains/${BRAIN_ID}/${DOWNLOAD}`,
    },
    {
      host: 'a server named by origin and brain ID',
      show: () => {
        installBrainOriginSource(() => ({ origin: 'http://127.0.0.1:52001', brainId: 'brn_a' }));
        return { okDesktop: {} };
      },
      href: `http://127.0.0.1:52001/v1/brains/brn_a/${DOWNLOAD}`,
    },
    {
      host: 'a page naming only its brain ID',
      show: () => {
        installBrainOriginSource(() => ({ origin: null, brainId: 'brn_a' }));
        return undefined;
      },
      href: `/v1/brains/brn_a/${DOWNLOAD}`,
    },
    {
      host: 'a page showing a brain on this computer by its path',
      show: () => browserWindow(`/this-device/${resourceIdFromUuid('brain', BRAIN_ID)}/notes`),
      href: `/v1/brains/${resourceIdFromUuid('brain', BRAIN_ID)}/${DOWNLOAD}`,
    },
    {
      host: 'a local server that names no brain',
      show: () => undefined,
      href: `/v1/brains/local/${DOWNLOAD}`,
    },
  ])(
    'one version of a file on $host is read from the version download route of the shown brain',
    ({ show, href }) => {
      g.window = show();
      const built = assetVersionHref(ASSET_ID, VERSION_ID);
      expect(built).toBe(href);
      expect([...new URL(built, 'https://cloud.example.com').searchParams.keys()]).toEqual([]);
    },
  );

  test('the file and version IDs are each one encoded path segment', () => {
    g.window = browserWindow(`/brains/${BRAIN_ID}`);
    expect(assetVersionHref('a/b', 'c d?e')).toBe(
      `/v1/brains/${BRAIN_ID}/assets/a%2Fb/versions/c%20d%3Fe/download`,
    );
  });
});

describe('isShownBrainAssetHref', () => {
  const OTHER = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  test.each([
    {
      host: 'a cloud browser page by brain ID',
      show: () => browserWindow(`/projects/${BRAIN_ID}`),
      other: `/v1/brains/${OTHER}/assets/${MINTED_ASSET}/versions/${MINTED_VERSION}/download`,
    },
    {
      host: 'a cloud browser page under a workspace and brain alias',
      show: () => browserWindow('/acme/handbook'),
      other: `/v1/workspaces/acme/brains/other/assets/${MINTED_ASSET}/versions/${MINTED_VERSION}/download`,
    },
    {
      host: 'a cloud brain in the desktop shell',
      show: () => desktopWindow(`https://cloud.example.com/brains/${BRAIN_ID}`),
      other: `https://cloud.example.com/v1/brains/${OTHER}/assets/${MINTED_ASSET}/versions/${MINTED_VERSION}/download`,
    },
  ])(
    'on $host, a file link of the shown brain is one of its files and others are not',
    ({ show, other }) => {
      g.window = show();
      for (const href of [
        assetHref('notes/clip.mp4'),
        toDesktopAssetHref('/notes/clip.mp4'),
        assetVersionHref(MINTED_ASSET, MINTED_VERSION),
      ])
        expect({ href, shown: isShownBrainAssetHref(href) }).toEqual({ href, shown: true });
      for (const href of [
        other,
        'https://media.example.com/clip.mp4',
        `${assetVersionHref(MINTED_ASSET, MINTED_VERSION).replace('/download', '')}`,
      ])
        expect({ href, shown: isShownBrainAssetHref(href) }).toEqual({ href, shown: false });
    },
  );

  test('on a cloud browser page, an absolute link to the shown brain on this origin is one of its files and the same path on another origin is not', () => {
    g.window = {
      location: { pathname: `/projects/${BRAIN_ID}`, origin: 'https://cloud.example.com' },
    };
    const copied = `https://cloud.example.com${assetHref('notes/clip.mp4')}#t=5`;
    expect(isShownBrainAssetHref(copied)).toBe(true);
    expect(isShownBrainAssetHref(copied.replace('cloud.example.com', 'media.example.com'))).toBe(
      false,
    );
    expect(
      isShownBrainAssetHref(
        `https://cloud.example.com/v1/brains/${OTHER}/assets/download?path=notes%2Fclip.mp4`,
      ),
    ).toBe(false);
  });
});

describe('isAssetRequestPath', () => {
  test('every file link a cloud desktop window builds is an asset request', () => {
    const brainUrl = `http://127.0.0.1:9000/projects/${BRAIN_ID}`;
    g.window = desktopWindow(brainUrl);
    const pathnames = [
      assetHref('notes/beach.png'),
      toDesktopAssetHref('/notes/plan.zip'),
      toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.pdf`),
    ].map((href) => new URL(href).pathname);
    expect(pathnames).toEqual([
      `/v1/brains/${BRAIN_ID}/assets/download`,
      `/v1/brains/${BRAIN_ID}/assets/download`,
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.pdf`,
    ]);
    expect(
      pathnames.map((pathname) =>
        isAssetRequestPath(
          pathname.startsWith('/v1/') ? pathname : pathname.slice(`/projects/${BRAIN_ID}`.length),
        ),
      ),
    ).toEqual([true, true, true]);
  });

  test('the path download route is an asset request on each brain mount', () => {
    expect(
      [
        '/v1/brains/local/assets/download',
        `/v1/brains/${BRAIN_ID}/assets/download`,
        '/v1/workspaces/acme/brains/handbook/assets/download',
      ].map(isAssetRequestPath),
    ).toEqual([true, true, true]);
  });

  test('routes beside the asset routes are not asset requests', () => {
    expect(
      [
        '/api/asset',
        `/v1/brains/${BRAIN_ID}/assets/lookup`,
        `/v1/brains/${BRAIN_ID}/assets/downloads`,
        `/v1/brains/${BRAIN_ID}/assets/download/plan.zip`,
        `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/download`,
        '/api/assets',
        '/api/documents',
        '/assets/plan.zip',
        '/notes/plan.zip',
        '/invite',
      ].map(isAssetRequestPath),
    ).toEqual([false, false, false, false, false, false, false, false, false, false]);
  });
});

const SHA = 'ab'.repeat(32);

const LOCAL_DOWNLOAD = '/v1/brains/local/assets/download';

describe('versionedAssetHref', () => {
  test('an unlisted version leaves every href byte-identical', () => {
    expect(versionedAssetHref('/assets/x.png', undefined)).toBe('/assets/x.png');
    expect(versionedAssetHref(`${LOCAL_DOWNLOAD}?path=notes%2Fbeach.png`, undefined)).toBe(
      `${LOCAL_DOWNLOAD}?path=notes%2Fbeach.png`,
    );
    expect(versionedAssetHref('/assets/clip.mp4#t=10', undefined)).toBe('/assets/clip.mp4#t=10');
    expect(versionedAssetHref('https://example.com/x.png', undefined)).toBe(
      'https://example.com/x.png',
    );
  });

  test('setting a download option replaces the value the link already carries', () => {
    const inline = `${LOCAL_DOWNLOAD}?path=docs%2Freport.pdf&disposition=inline&filename=old.pdf#page=2`;
    const saved = namedAttachmentAssetHref(attachmentAssetHref(inline), 'new.pdf');
    expect(saved).toBe(
      `${LOCAL_DOWNLOAD}?path=docs%2Freport.pdf&disposition=attachment&filename=new.pdf#page=2`,
    );
    const pinned = versionedAssetHref(
      versionedAssetHref(`${LOCAL_DOWNLOAD}?path=a.png`, 'one'),
      SHA,
    );
    expect(new URL(pinned, 'http://localhost').searchParams.getAll('etag')).toEqual([SHA]);
  });

  test('a path with no query gains the version as its query', () => {
    expect(versionedAssetHref('/assets/x.png', SHA)).toBe(`/assets/x.png?v=${SHA}`);
  });

  test('a path download route keeps its path parameter and gains the version as its etag', () => {
    for (const route of [
      LOCAL_DOWNLOAD,
      `https://cloud.example.com/v1/brains/${BRAIN_ID}/assets/download`,
      '/v1/workspaces/acme/brains/handbook/assets/download',
    ]) {
      const href = versionedAssetHref(`${route}?path=notes%2Fbeach.png`, SHA);
      expect(href).toBe(`${route}?path=notes%2Fbeach.png&etag=${SHA}`);
      const url = new URL(href, 'http://localhost');
      expect({
        path: url.searchParams.get('path'),
        etag: url.searchParams.get('etag'),
        v: url.searchParams.get('v'),
      }).toEqual({ path: 'notes/beach.png', etag: SHA, v: null });
    }
  });

  test('a link that is not a download route keeps the version parameter it carries today', () => {
    for (const href of [
      '/notes/beach.png',
      'http://127.0.0.1:52001/notes/beach.png?openknowledge-brain-id=brn_a',
      `/brains/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.png`,
      '/api/asset?path=notes%2Fbeach.png',
      `/v1/brains/${BRAIN_ID}/assets/lookup?path=notes%2Fbeach.png`,
    ])
      expect(new URL(versionedAssetHref(href, SHA), 'http://localhost').searchParams.get('v')).toBe(
        SHA,
      );
  });

  test('the version goes into the query, before a fragment, so the fragment stays a fragment', () => {
    expect(versionedAssetHref('/assets/clip.mp4#t=10', SHA)).toBe(`/assets/clip.mp4?v=${SHA}#t=10`);
    expect(versionedAssetHref(`${LOCAL_DOWNLOAD}?path=clip.mp4#t=10`, SHA)).toBe(
      `${LOCAL_DOWNLOAD}?path=clip.mp4&etag=${SHA}#t=10`,
    );
    const url = new URL(versionedAssetHref('/assets/clip.mp4#t=10', SHA), 'http://localhost');
    expect({ pathname: url.pathname, v: url.searchParams.get('v'), hash: url.hash }).toEqual({
      pathname: '/assets/clip.mp4',
      v: SHA,
      hash: '#t=10',
    });
  });

  test('a size-and-modified version is URL-encoded and reads back unchanged', () => {
    const version = '4096-2026-10-01T00:00:00.000Z';
    const href = versionedAssetHref('/assets/x.png', version);
    expect(href).toBe('/assets/x.png?v=4096-2026-10-01T00%3A00%3A00.000Z');
    expect(new URL(href, 'http://localhost').searchParams.get('v')).toBe(version);
  });

  test('a version holding query or fragment delimiters cannot split the href', () => {
    const version = 'a&b=c #d?e';
    const href = versionedAssetHref(`${LOCAL_DOWNLOAD}?path=x.png`, version);
    expect(href).toBe(`${LOCAL_DOWNLOAD}?path=x.png&etag=a%26b%3Dc%20%23d%3Fe`);
    const url = new URL(href, 'http://localhost');
    expect({
      path: url.searchParams.get('path'),
      etag: url.searchParams.get('etag'),
      hash: url.hash,
    }).toEqual({ path: 'x.png', etag: version, hash: '' });
  });
});

describe('a versioned request href composed with the host prefix', () => {
  test('a desktop local window requests the versioned path on its loopback origin', () => {
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(versionedAssetHref(toDesktopAssetHref('/assets/x.png'), SHA)).toBe(
      `http://127.0.0.1:52001/assets/x.png?v=${SHA}`,
    );
    expect(versionedAssetHref(assetHref('notes/beach.png'), SHA)).toBe(
      `http://127.0.0.1:52001${LOCAL_DOWNLOAD}?path=notes%2Fbeach.png&etag=${SHA}`,
    );
  });

  test('a desktop local window with no listed version keeps the plain prefixed path', () => {
    g.window = desktopWindow('http://127.0.0.1:52001');
    expect(versionedAssetHref(toDesktopAssetHref('/assets/x.png'), undefined)).toBe(
      'http://127.0.0.1:52001/assets/x.png',
    );
  });

  test('a cloud browser page requests the versioned record by query on its brain mount', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}/`);
    expect(versionedAssetHref(toDesktopAssetHref('/assets/x.png'), SHA)).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fassets%2Fx.png&etag=${SHA}`,
    );
    expect(versionedAssetHref(assetHref('notes/beach sunset.png'), SHA)).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fbeach%20sunset.png&etag=${SHA}`,
    );
  });
});

describe('mapSrcsetUrls', () => {
  const tag = (url: string) => `<${url}>`;

  test('maps every candidate URL and keeps each descriptor', () => {
    expect(mapSrcsetUrls('a.png 1x, b.png 2x', tag)).toBe('<a.png> 1x, <b.png> 2x');
    expect(mapSrcsetUrls('a.png 400w,b.png 800w', tag)).toBe('<a.png> 400w, <b.png> 800w');
  });

  test('a candidate with no descriptor stays bare', () => {
    expect(mapSrcsetUrls('a.png, b.png 2x', tag)).toBe('<a.png>, <b.png> 2x');
    expect(mapSrcsetUrls('  a.png  ', tag)).toBe('<a.png>');
  });

  test('a comma inside a URL stays part of that URL', () => {
    expect(mapSrcsetUrls('img,v1.png 1x, img,v2.png 2x', tag)).toBe(
      '<img,v1.png> 1x, <img,v2.png> 2x',
    );
  });

  test('a comma inside a parenthesized descriptor does not split the candidate', () => {
    expect(mapSrcsetUrls('a.png (1, 2) 1x, b.png 2x', tag)).toBe('<a.png> (1, 2) 1x, <b.png> 2x');
  });

  test('stray separators between candidates are dropped', () => {
    expect(mapSrcsetUrls(',a.png 1x,, ,b.png 2x,', tag)).toBe('<a.png> 1x, <b.png> 2x');
  });

  test('a srcset the mapper leaves alone comes back byte-identical', () => {
    const srcset = 'a.png 1x,b.png   2x';
    expect(mapSrcsetUrls(srcset, (url) => url)).toBe(srcset);
    expect(mapSrcsetUrls('', tag)).toBe('');
  });

  test('candidates resolve through the same host prefix and version as src', () => {
    g.window = browserWindow('/acme/handbook');
    expect(
      mapSrcsetUrls('/notes/a.png 1x, https://example.com/b.png 2x', (url) =>
        versionedAssetHref(toDesktopAssetHref(url), url.startsWith('/') ? SHA : undefined),
      ),
    ).toBe(
      `/v1/workspaces/acme/brains/handbook/assets/download?path=%2Fnotes%2Fa.png&etag=${SHA} 1x, https://example.com/b.png 2x`,
    );
  });
});

test('a local asset names its one brain through versioning and each source-set candidate', () => {
  installBrainOriginSource(() => ({ origin: null, brainId: BRAIN_ID }));
  const root = 'http://localhost';
  const check = (href: string) =>
    expect(new URL(href, root).searchParams.getAll('openknowledge-brain-id')).toEqual([BRAIN_ID]);
  const href = toDesktopAssetHref('/photo.png?size=large#part');
  check(toDesktopAssetHref(href));
  const versioned = new URL(versionedAssetHref(href, 'v2'), root);
  check(versioned.href);
  expect(versioned.searchParams.get('size')).toBe('large');
  expect(versioned.hash).toBe('#part');
  expect(versionedAssetHref(assetHref('folder/photo.png'), 'v2')).toBe(
    `/v1/brains/${BRAIN_ID}/assets/download?path=folder%2Fphoto.png&etag=v2`,
  );
  expect(assetVersionHref('photo', 'v2')).toBe(
    `/v1/brains/${BRAIN_ID}/assets/photo/versions/v2/download`,
  );
  const sources = mapSrcsetUrls('/photo.png 1x, /large.png 2x', toDesktopAssetHref);
  expect(sources).toBe(
    `/photo.png?openknowledge-brain-id=${BRAIN_ID} 1x, /large.png?openknowledge-brain-id=${BRAIN_ID} 2x`,
  );
  for (const external of ['https://other.example/photo.png', '//other.example/photo.png'])
    expect(toDesktopAssetHref(external)).toBe(external);
});

describe('parseAssetPathRequest', () => {
  const read = (href: string) => parseAssetPathRequest(new URL(href, 'https://host.example'));

  test.each([
    { host: 'a local browser page', show: () => undefined, brains: [] },
    {
      host: 'a local desktop window',
      show: () => desktopWindow('http://127.0.0.1:52001'),
      brains: [],
    },
    {
      host: 'a cloud browser page under brains',
      show: () => browserWindow(`/brains/${BRAIN_ID}/notes`),
      brains: [BRAIN_ID],
    },
    {
      host: 'a cloud browser page under projects',
      show: () => browserWindow(`/projects/${BRAIN_ID}`),
      brains: [BRAIN_ID],
    },
    {
      host: 'a cloud desktop window',
      show: () => desktopWindow(`https://cloud.example.com/projects/${BRAIN_ID}`),
      brains: [BRAIN_ID],
    },
  ])('a file link built on $host reads back its path, etag and brain', ({ show, brains }) => {
    g.window = show();
    expect(read(versionedAssetHref(assetHref('notes/beach sunset.png'), 'sha-1'))).toEqual({
      path: 'notes/beach sunset.png',
      etag: 'sha-1',
      brains: { kind: 'by-id', ids: brains },
    });
    expect(read(assetHref('/notes/a.png'))).toEqual({
      path: '/notes/a.png',
      etag: undefined,
      brains: { kind: 'by-id', ids: brains },
    });
  });

  test('a local brain named by id on the brain mount is the brain the link names', () => {
    installBrainOriginSource(() => ({ origin: 'http://127.0.0.1:52001', brainId: BRAIN_ID }));
    expect(read(assetHref('notes/a.png'))?.brains).toEqual({ kind: 'by-id', ids: [BRAIN_ID] });
  });

  test('a link on a brain mount and naming a brain in its query names both', () => {
    const other = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const brains = read(
      `/v1/brains/${BRAIN_ID}/assets/download?path=a.png&openknowledge-brain-id=${other}`,
    )?.brains;
    expect(brains?.kind === 'by-id' ? [...brains.ids].sort() : brains).toEqual(
      [BRAIN_ID, other].sort(),
    );
  });

  test('a link on a local server names only the brains its query names', () => {
    expect(read('/v1/brains/local/assets/download?path=a.png')?.brains).toEqual({
      kind: 'by-id',
      ids: [],
    });
    expect(
      read(`/v1/brains/local/assets/download?path=a.png&openknowledge-brain-id=${BRAIN_ID}`)
        ?.brains,
    ).toEqual({
      kind: 'by-id',
      ids: [BRAIN_ID],
    });
  });

  test('a link under a workspace and brain alias does not name its brain by id', () => {
    g.window = browserWindow('/acme/handbook/notes');
    expect(read(assetHref('notes/a.png'))).toEqual({
      path: 'notes/a.png',
      etag: undefined,
      brains: { kind: 'other-mount' },
    });
  });

  test('the etag a link carries is read back, and a v parameter is not', () => {
    g.window = browserWindow(`/brains/${BRAIN_ID}`);
    expect(read(`${assetHref('a.png')}&v=old`)?.etag).toBeUndefined();
    expect(read(`${assetHref('a.png')}&etag=new&v=old`)?.etag).toBe('new');
  });

  test('a link that does not read a file by path is not a path request', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(
      [
        assetVersionHref('0f8b6a52-3c41-4f4e-9d0e-6a2b5c7d8e9f', '9f'.repeat(16)),
        toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.pdf`),
        `/v1/brains/${BRAIN_ID}/assets/download?path=`,
        `/v1/brains/${BRAIN_ID}/assets/downloads?path=a.png`,
        `/v1/brains/${BRAIN_ID}/assets/lookup?path=a.png`,
        `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/download?path=a.png`,
        `/projects/${BRAIN_ID}/api/asset?path=a.png`,
        '/api/asset?path=a.png',
        `/projects/${BRAIN_ID}/notes/a.png`,
      ].map(read),
    ).toEqual([null, null, null, null, null, null, null, null, null]);
  });
});

describe('assetFetchHref', () => {
  test.each([
    {
      host: 'a local server that names no brain',
      show: () => undefined,
      href: `${LOCAL_DOWNLOAD}?path=images%2Fa.png&etag=sha-1`,
    },
    {
      host: 'a cloud browser page',
      show: () => browserWindow(`/projects/${BRAIN_ID}`),
      href: `/v1/brains/${BRAIN_ID}/assets/download?path=images%2Fa.png&etag=sha-1`,
    },
    {
      host: 'a cloud browser page the shell names by its brain path',
      show: () => {
        installCloudBrainPathSource(() => `/brains/${BRAIN_ID}`);
        return browserWindow('/acme/handbook');
      },
      href: `/v1/brains/${BRAIN_ID}/assets/download?path=images%2Fa.png&etag=sha-1`,
    },
  ])(
    'a version of a file on $host is requested from the shown brain by path and etag',
    ({ show, href }) => {
      g.window = show();
      expect(assetFetchHref('images/a.png', 'sha-1')).toBe(href);
    },
  );

  test.each(['notes/beach sunset.png', 'notes/a?b#c&v=2.png', '/notes/100%.png'])(
    'the request for %j reads back the same path and etag',
    (path) => {
      const etag = `"sha256-${'aa'.repeat(32)}"`;
      expect(
        parseAssetPathRequest(new URL(assetFetchHref(path, etag), 'https://host.example')),
      ).toEqual({ path, etag, brains: { kind: 'by-id', ids: [] } });
    },
  );
});

describe('attachmentAssetHref', () => {
  test('a file link on a cloud browser page asks to be saved, by path or by content hash', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(attachmentAssetHref(assetHref('notes/plan.pdf'))).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fplan.pdf&disposition=attachment`,
    );
    expect(attachmentAssetHref(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.pdf`))).toBe(
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.pdf?download=1`,
    );
  });

  test('a file link on a local server asks to be saved by path, and a bare content path keeps download', () => {
    expect(attachmentAssetHref(assetHref('notes/plan.pdf'))).toBe(
      `${LOCAL_DOWNLOAD}?path=notes%2Fplan.pdf&disposition=attachment`,
    );
    installBrainOriginSource(() => ({ origin: 'http://127.0.0.1:52001', brainId: 'brn_a' }));
    expect(attachmentAssetHref(toDesktopAssetHref('/notes/plan.pdf'))).toBe(
      'http://127.0.0.1:52001/notes/plan.pdf?openknowledge-brain-id=brn_a&download=1',
    );
  });

  test('a download link that keeps a fragment asks to be saved in its query', () => {
    g.window = browserWindow(`/brains/${BRAIN_ID}`);
    const href = attachmentAssetHref(toDesktopAssetHref('/docs/spec.pdf#page=2'));
    expect(href).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fdocs%2Fspec.pdf&disposition=attachment#page=2`,
    );
    expect(new URL(href, 'https://cloud.example.com').searchParams.get('disposition')).toBe(
      'attachment',
    );
  });

  test('a version download link asks to be saved by attachment disposition, on each brain mount', () => {
    for (const [pathname, mount] of [
      [`/brains/${BRAIN_ID}`, `/v1/brains/${BRAIN_ID}`],
      ['/acme/handbook', '/v1/workspaces/acme/brains/handbook'],
    ]) {
      g.window = browserWindow(pathname);
      expect(attachmentAssetHref(assetVersionHref(MINTED_ASSET, MINTED_VERSION))).toBe(
        `${mount}/assets/${MINTED_ASSET}/versions/${MINTED_VERSION}/download?disposition=attachment`,
      );
    }
  });
});

describe('namedAttachmentAssetHref', () => {
  test('a link that asks to be saved carries the name to save it under', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(
      namedAttachmentAssetHref(
        attachmentAssetHref(assetHref('notes/plan.pdf')),
        'Q3 plan & notes.pdf',
      ),
    ).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=notes%2Fplan.pdf&disposition=attachment&filename=Q3%20plan%20%26%20notes.pdf`,
    );
  });

  test('a link that asks to be saved by its content hash carries the name to save it under', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    expect(
      namedAttachmentAssetHref(
        attachmentAssetHref(toDesktopAssetHref(`/assets/sha256-${LEAF_SHA}.pdf`)),
        'plan.pdf',
      ),
    ).toBe(`/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.pdf?download=1&filename=plan.pdf`);
  });

  test('a download link with a fragment carries the name in its query', () => {
    g.window = browserWindow(`/brains/${BRAIN_ID}`);
    expect(
      namedAttachmentAssetHref(
        attachmentAssetHref(toDesktopAssetHref('/docs/spec.pdf#page=2')),
        'spec.pdf',
      ),
    ).toBe(
      `/v1/brains/${BRAIN_ID}/assets/download?path=%2Fdocs%2Fspec.pdf&disposition=attachment&filename=spec.pdf#page=2`,
    );
  });

  test('a version download link that asks to be saved carries the name to save it under', () => {
    g.window = browserWindow(`/brains/${BRAIN_ID}`);
    expect(
      namedAttachmentAssetHref(
        attachmentAssetHref(assetVersionHref(MINTED_ASSET, MINTED_VERSION)),
        'old plan.pdf',
      ),
    ).toBe(
      `/v1/brains/${BRAIN_ID}/assets/${MINTED_ASSET}/versions/${MINTED_VERSION}/download?disposition=attachment&filename=old%20plan.pdf`,
    );
  });

  test('a link that does not ask to be saved is left as it is', () => {
    g.window = browserWindow(`/projects/${BRAIN_ID}`);
    for (const href of [
      assetHref('notes/plan.pdf'),
      `${assetHref('notes/plan.pdf')}&disposition=inline`,
      `${assetHref('notes/plan.pdf')}&download=1`,
      `${assetHref('notes/plan.pdf')}#page=2&disposition=attachment`,
      `/projects/${BRAIN_ID}/assets/sha256-${LEAF_SHA}.pdf?download=0`,
      '/notes/plan.pdf',
      assetVersionHref(MINTED_ASSET, MINTED_VERSION),
      `${assetVersionHref(MINTED_ASSET, MINTED_VERSION)}?download=1`,
      `${assetVersionHref(MINTED_ASSET, MINTED_VERSION)}?disposition=inline`,
    ])
      expect(namedAttachmentAssetHref(href, 'plan.pdf')).toBe(href);
  });
});
