#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

export const DOWNLOADS_START = '<!-- ok-downloads:start -->';
export const DOWNLOADS_END = '<!-- ok-downloads:end -->';

const ROWS = [
  { platform: 'macOS', arch: 'Apple Silicon', suffix: '-arm64.dmg' },
  { platform: 'Windows', arch: 'x64', suffix: '-Setup-x64.exe' },
  { platform: 'Windows', arch: 'arm64', suffix: '-Setup-arm64.exe' },
  { platform: 'Debian / Ubuntu', arch: 'x64', suffix: '-amd64.deb' },
  { platform: 'Debian / Ubuntu', arch: 'arm64', suffix: '-arm64.deb' },
  { platform: 'Fedora / RHEL', arch: 'x64', suffix: '-x86_64.rpm' },
  { platform: 'Fedora / RHEL', arch: 'arm64', suffix: '-aarch64.rpm' },
];

const BETA_TRACKS = [
  {
    stem: 'OpenKnowledge-Beta',
    label: 'OpenKnowledge Beta (isolated)',
    note: 'installs a separate app, `OpenKnowledge Beta`, with its own settings and data.',
  },
  {
    stem: 'OpenKnowledge',
    label: 'Legacy Beta',
    note: 'is only for a machine already running the legacy Beta: it updates the app named `OpenKnowledge` in place and keeps its settings, and on a machine with Stable `OpenKnowledge` it replaces that app and moves it to the Beta channel.',
  },
];

export function stripDownloadsBlock(body) {
  return body.replace(/\n?<!-- ok-downloads:start -->[\s\S]*?<!-- ok-downloads:end -->\n?/g, '\n');
}

export function renderDownloadsBlock({ tag, repo, assetNames }) {
  const isBeta = tag.includes('-beta.');
  const tracks = isBeta ? BETA_TRACKS : [{ stem: 'OpenKnowledge', label: '', note: '' }];
  const rows = [];
  const renderedTracks = new Set();
  for (const { platform, arch, suffix } of ROWS) {
    for (const track of tracks) {
      const { stem, label } = track;
      const name = stem + suffix;
      if (!assetNames.includes(name)) continue;
      renderedTracks.add(track);
      const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
      const trackCell = isBeta ? ` ${label} |` : '';
      rows.push(`| ${platform} | ${arch} |${trackCell} [${name}](${url}) |`);
    }
  }
  if (rows.length === 0) return null;
  const trackNotes = tracks
    .filter((track) => isBeta && renderedTracks.has(track))
    .map(({ label, note }) => `**${label}** ${note}`);
  return [
    DOWNLOADS_START,
    '## Downloads',
    '',
    ...(trackNotes.length > 0 ? [trackNotes.join(' '), ''] : []),
    isBeta
      ? '| Platform | Architecture | Track | Download |'
      : '| Platform | Architecture | Download |',
    isBeta ? '| --- | --- | --- | --- |' : '| --- | --- | --- |',
    ...rows,
    DOWNLOADS_END,
  ].join('\n');
}

export function upsertDownloadsBlock({ body, tag, repo, assetNames }) {
  const block = renderDownloadsBlock({ tag, repo, assetNames });
  const withoutOld = stripDownloadsBlock(body);
  if (block == null) return withoutOld === body ? body : withoutOld;
  const trimmed = withoutOld.replace(/\s+$/, '');
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function parseArgs(argv) {
  const args = { tag: '', repo: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tag') args.tag = argv[i + 1] ?? '';
    if (argv[i] === '--repo') args.repo = argv[i + 1] ?? '';
  }
  return args;
}

function main() {
  const { tag, repo } = parseArgs(process.argv.slice(2));
  if (!tag || !repo) {
    process.stderr.write(
      'usage: render-release-downloads.mjs --tag <vX.Y.Z> --repo <owner/name>  (release JSON on stdin)\n',
    );
    process.exitCode = 1;
    return;
  }
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    let release;
    try {
      release = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      process.stderr.write(
        `render-release-downloads: stdin is not valid JSON (${error.message})\n`,
      );
      process.exitCode = 1;
      return;
    }
    const body = typeof release.body === 'string' ? release.body : '';
    const assetNames = Array.isArray(release.assets)
      ? release.assets.map((a) => a?.name).filter((n) => typeof n === 'string')
      : [];
    process.stdout.write(upsertDownloadsBlock({ body, tag, repo, assetNames }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
