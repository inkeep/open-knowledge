import { describe, expect, test } from 'vitest';
import {
  DOWNLOADS_END,
  DOWNLOADS_START,
  renderDownloadsBlock,
  stripDownloadsBlock,
  upsertDownloadsBlock,
} from './render-release-downloads.mjs';

const REPO = 'inkeep/openknowledge';
const TAG = 'v0.43.0';

const ALL_INSTALLERS = [
  'OpenKnowledge-arm64.dmg',
  'OpenKnowledge-Setup-x64.exe',
  'OpenKnowledge-Setup-arm64.exe',
  'OpenKnowledge-amd64.deb',
  'OpenKnowledge-arm64.deb',
  'OpenKnowledge-x86_64.rpm',
  'OpenKnowledge-aarch64.rpm',
];

const ALL_ASSETS = [
  ...ALL_INSTALLERS,
  'OpenKnowledge-arm64.dmg.blockmap',
  'OpenKnowledge-0.43.0-arm64-mac.zip',
  'OpenKnowledge-0.43.0-arm64-mac.zip.blockmap',
  'latest-mac.yml',
  'latest.yml',
  'latest-linux.yml',
  'latest-linux-arm64.yml',
];

const INSTALLER_PLATFORMS = [
  { platform: 'macOS', arch: 'Apple Silicon', suffix: '-arm64.dmg' },
  { platform: 'Windows', arch: 'x64', suffix: '-Setup-x64.exe' },
  { platform: 'Windows', arch: 'arm64', suffix: '-Setup-arm64.exe' },
  { platform: 'Debian / Ubuntu', arch: 'x64', suffix: '-amd64.deb' },
  { platform: 'Debian / Ubuntu', arch: 'arm64', suffix: '-arm64.deb' },
  { platform: 'Fedora / RHEL', arch: 'x64', suffix: '-x86_64.rpm' },
  { platform: 'Fedora / RHEL', arch: 'arm64', suffix: '-aarch64.rpm' },
];

function readTable(block) {
  const [header, , ...rows] = block
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    );
  return { header, rows };
}

function readLink(cell) {
  const match = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(cell);
  return match ? { name: match[1], url: match[2] } : null;
}

function trackOf(cell) {
  if (/\blegacy\b/i.test(cell)) return 'legacy';
  if (/\b(?:beta|isolated)\b/i.test(cell)) return 'isolated';
  return `unlabelled: ${cell}`;
}

const BETA_BODY =
  'Delta since previous beta v0.43.0-beta.4\n\n### Patch Changes\n\n- fix a thing\n\n<!-- ok-consumed-set: ["abc"] -->\n';

describe('renderDownloadsBlock', () => {
  test('renders one row per present installer, none for updater plumbing', () => {
    const block = renderDownloadsBlock({ tag: TAG, repo: REPO, assetNames: ALL_ASSETS });
    for (const name of ALL_INSTALLERS) {
      expect(block).toContain(
        `[${name}](https://github.com/${REPO}/releases/download/${TAG}/${name})`,
      );
    }
    expect(block).not.toContain('mac.zip');
    expect(block).not.toContain('.blockmap');
    expect(block).not.toContain('.yml');
  });

  test('offers installers for both Beta tracks and identifies the legacy downloads', () => {
    const tag = 'v0.89.20-beta.0';
    const isolatedInstallers = ALL_INSTALLERS.map((name) =>
      name.replace('OpenKnowledge-', 'OpenKnowledge-Beta-'),
    );
    const installers = [...ALL_INSTALLERS, ...isolatedInstallers];
    const block = renderDownloadsBlock({
      tag,
      repo: REPO,
      assetNames: [
        ...installers,
        'beta.yml',
        'beta-product.yml',
        'OpenKnowledge-Beta-arm64.dmg.blockmap',
        'OpenKnowledge-Beta-0.89.20-beta.0-arm64-mac.zip',
      ],
    });
    const releaseUrl = `https://github.com/${REPO}/releases/download/${tag}`;
    const { header, rows } = readTable(block);
    expect(header).toEqual(['Platform', 'Architecture', 'Track', 'Download']);
    const rendered = rows.map(([platform, arch, track, download, ...extra]) => ({
      platform,
      arch,
      track: trackOf(track),
      download: readLink(download),
      extra,
    }));
    const expected = INSTALLER_PLATFORMS.flatMap(({ platform, arch, suffix }) =>
      [
        { track: 'isolated', name: `OpenKnowledge-Beta${suffix}` },
        { track: 'legacy', name: `OpenKnowledge${suffix}` },
      ].map(({ track, name }) => ({
        platform,
        arch,
        track,
        download: { name, url: `${releaseUrl}/${name}` },
        extra: [],
      })),
    );
    const byIdentity = (a, b) =>
      JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
    expect([...rendered].sort(byIdentity)).toEqual([...expected].sort(byIdentity));
    const prose = block
      .split('\n')
      .filter((line) => !line.startsWith('|') && !line.startsWith('<!--'));
    const legacyCue = prose.find((line) => /\blegacy\b/i.test(line));
    expect(legacyCue).toMatch(/\blegacy\b[^`]*`OpenKnowledge`/i);
    expect(legacyCue).toMatch(/\bisolated\b[^`]*`OpenKnowledge Beta`/i);
  });

  test('omits rows for absent installers instead of rendering dead links', () => {
    const block = renderDownloadsBlock({
      tag: TAG,
      repo: REPO,
      assetNames: ['OpenKnowledge-arm64.dmg', 'OpenKnowledge-amd64.deb'],
    });
    expect(block).toContain('OpenKnowledge-arm64.dmg');
    expect(block).toContain('OpenKnowledge-amd64.deb');
    expect(block).not.toContain('Setup-x64');
    expect(block).not.toContain('.rpm');
  });

  test('labels each attached Mac installer with its own Beta track on a Mac-only cut', () => {
    const tag = 'v0.89.19-beta.0';
    const legacy = 'OpenKnowledge-arm64.dmg';
    const isolated = 'OpenKnowledge-Beta-arm64.dmg';
    const block = renderDownloadsBlock({
      tag,
      repo: REPO,
      assetNames: [isolated, legacy, 'beta-mac.yml', 'beta-product-mac.yml'],
    });
    const links = block
      .replace(/<!--.*?-->/gs, '')
      .split('\n')
      .filter((line) => line.includes('/releases/download/'));
    const releaseUrl = `https://github.com/${REPO}/releases/download/${tag}`;
    const legacyRow = links.find((line) => line.includes(`(${releaseUrl}/${legacy})`));
    const isolatedRow = links.find((line) => line.includes(`(${releaseUrl}/${isolated})`));
    expect(legacyRow).toMatch(/\blegacy\b/i);
    expect(isolatedRow).toBeDefined();
    const isolatedLabel = isolatedRow.replace(/\]\([^)]+\)/g, ']').replace(isolated, '');
    expect(isolatedLabel).toMatch(/\b(beta|isolated)\b/i);
    expect(isolatedRow).not.toMatch(/\blegacy\b/i);
    expect(links).toHaveLength(2);
    for (const row of links) {
      expect(row).toContain('macOS');
      expect(row).toContain('Apple Silicon');
    }
  });

  test('keeps Stable downloads free of Beta track labels', () => {
    const block = renderDownloadsBlock({ tag: TAG, repo: REPO, assetNames: ALL_ASSETS });
    const { header, rows } = readTable(block);
    expect(header).toEqual(['Platform', 'Architecture', 'Download']);
    expect(rows).toHaveLength(ALL_INSTALLERS.length);
    for (const row of rows) {
      expect(row).toHaveLength(3);
      expect(readLink(row[2])?.url).toBe(
        `https://github.com/${REPO}/releases/download/${TAG}/${readLink(row[2])?.name}`,
      );
    }
    expect(rows.map((row) => readLink(row[2])?.name)).toContain('OpenKnowledge-Setup-x64.exe');
    expect(block).not.toMatch(/\b(?:beta|legacy|isolated)\b/i);
  });

  test('returns null when no known installer is attached', () => {
    expect(renderDownloadsBlock({ tag: TAG, repo: REPO, assetNames: ['latest.yml'] })).toBeNull();
    expect(renderDownloadsBlock({ tag: TAG, repo: REPO, assetNames: [] })).toBeNull();
  });

  test('URLs are tag-pinned, never latest/download', () => {
    const block = renderDownloadsBlock({ tag: TAG, repo: REPO, assetNames: ALL_ASSETS });
    expect(block).toContain(`/releases/download/${TAG}/`);
    expect(block).not.toContain('/releases/latest/');
  });
});

describe('upsertDownloadsBlock', () => {
  test('appends the block after the existing body, preserving it byte-for-byte', () => {
    const out = upsertDownloadsBlock({
      body: BETA_BODY,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    expect(out.startsWith(BETA_BODY.trimEnd())).toBe(true);
    expect(out).toContain('<!-- ok-consumed-set: ["abc"] -->');
    expect(out).toContain(DOWNLOADS_START);
    expect(out).toContain(DOWNLOADS_END);
  });

  test('is idempotent: re-rendering replaces the previous block, never stacks', () => {
    const once = upsertDownloadsBlock({
      body: BETA_BODY,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    const twice = upsertDownloadsBlock({
      body: once,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    expect(twice).toBe(once);
    expect(twice.split(DOWNLOADS_START).length).toBe(2);
  });

  test('a re-render with fewer assets drops the missing rows', () => {
    const once = upsertDownloadsBlock({
      body: BETA_BODY,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    const rerender = upsertDownloadsBlock({
      body: once,
      tag: TAG,
      repo: REPO,
      assetNames: ['OpenKnowledge-arm64.dmg'],
    });
    expect(rerender).toContain('OpenKnowledge-arm64.dmg');
    expect(rerender).not.toContain('Setup-x64');
  });

  test('no installers → the body stays unchanged (no empty Downloads section)', () => {
    expect(
      upsertDownloadsBlock({ body: BETA_BODY, tag: TAG, repo: REPO, assetNames: ['latest.yml'] }),
    ).toBe(BETA_BODY);
  });

  test('a re-render with NO installers strips a previously-rendered block', () => {
    const withBlock = upsertDownloadsBlock({
      body: BETA_BODY,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    const rerender = upsertDownloadsBlock({
      body: withBlock,
      tag: TAG,
      repo: REPO,
      assetNames: ['latest.yml'],
    });
    expect(rerender).not.toContain(DOWNLOADS_START);
    expect(rerender).not.toContain('## Downloads');
    expect(rerender).toContain('<!-- ok-consumed-set: ["abc"] -->');
  });

  test('works on an empty body (manual releases have none)', () => {
    const out = upsertDownloadsBlock({ body: '', tag: TAG, repo: REPO, assetNames: ALL_ASSETS });
    expect(out.startsWith(DOWNLOADS_START)).toBe(true);
  });
});

describe('stripDownloadsBlock', () => {
  test('removes the block and leaves the rest of the body intact', () => {
    const withBlock = upsertDownloadsBlock({
      body: BETA_BODY,
      tag: TAG,
      repo: REPO,
      assetNames: ALL_ASSETS,
    });
    const stripped = stripDownloadsBlock(withBlock);
    expect(stripped).not.toContain(DOWNLOADS_START);
    expect(stripped).not.toContain('## Downloads');
    expect(stripped).toContain('<!-- ok-consumed-set: ["abc"] -->');
    expect(stripped).toContain('fix a thing');
  });

  test('passes through a body with no block untouched', () => {
    expect(stripDownloadsBlock(BETA_BODY)).toBe(BETA_BODY);
  });
});
