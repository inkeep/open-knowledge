import { describe, expect, test } from 'vitest';
import {
  assetDownloadName,
  displayNameWithServedExtension,
  GENERIC_ASSET_CLASS,
  SKILL_FILE_ASSET_EXT,
  TEXT_ASSET_CLASS,
} from './asset-type.ts';

describe('a download name never claims a kind its bytes are not', () => {
  test.each([
    ['data.png', 'data.txt'],
    ['DATA.PNG', 'DATA.txt'],
    ['clip.mov', 'clip.txt'],
    ['song.mp3', 'song.txt'],
    ['report.pdf', 'report.txt'],
    ['bundle.tar.gz', 'bundle.tar.txt'],
    ['slides.pptx', 'slides.txt'],
    ['logo.svg', 'logo.txt'],
    ['font.eot', 'font.txt'],
    ['setup.exe', 'setup.txt'],
    ['installer.dmg', 'installer.txt'],
    ['app.apk', 'app.txt'],
    ['clip.webm', 'clip.txt'],
    ['font.woff2', 'font.txt'],
    ['song.flac', 'song.txt'],
    ['pack.zip', 'pack.txt'],
  ])('a text-class file named %j downloads as %j', (stored, expected) => {
    expect(assetDownloadName(stored, TEXT_ASSET_CLASS)).toBe(expected);
  });

  test.each([
    'src/a.ts',
    'x.toml',
    'x.xml',
    'run.js',
    'a.ts',
    'Makefile',
    'notes.log',
    '.gitignore',
    '.png',
    'index.html',
    'install.sh',
    'script.py',
    'data.json',
    'table.csv',
    'notes.txt',
    'config.yaml',
    'track.gpx',
    'doc.rtf',
    'Cargo.lock',
  ])('a text-class file named %j keeps its own name', (stored) => {
    const leaf = stored.slice(stored.lastIndexOf('/') + 1);
    expect(assetDownloadName(leaf, TEXT_ASSET_CLASS)).toBe(leaf);
  });

  test.each([['tool.exe'], ['report.doc'], ['payload.weird'], ['LICENSE']])(
    'a generic file named %j keeps its own name',
    (stored) => {
      expect(assetDownloadName(stored, GENERIC_ASSET_CLASS)).toBe(stored);
    },
  );

  test('a skill companion keeps its own name whatever it claims', () => {
    expect(assetDownloadName('diagram.png', SKILL_FILE_ASSET_EXT)).toBe('diagram.png');
  });

  test.each([
    ['photo.png', 'jpg', 'photo.jpg'],
    ['photo.jpeg', 'jpg', 'photo.jpg'],
    ['README', 'png', 'README.png'],
    ['', 'pdf', 'file.pdf'],
  ])('a typed file named %j as class %s downloads as %j', (stored, assetClass, expected) => {
    expect(assetDownloadName(stored, assetClass)).toBe(expected);
  });

  test('control and bidi characters are stripped before the name is judged', () => {
    expect(assetDownloadName('data\u202e.png', TEXT_ASSET_CLASS)).toBe('data.txt');
    expect(assetDownloadName('\u0001', TEXT_ASSET_CLASS)).toBe('file');
  });
});

describe('a display name downloads with the served file extension', () => {
  test.each([
    ['Quarterly spec', 'spec.pdf', 'Quarterly spec.pdf'],
    ['Roadmap v1.2', 'spec.pdf', 'Roadmap v1.2.pdf'],
    ['Roadmap v1.2.PDF', 'spec.pdf', 'Roadmap v1.2.PDF'],
    ['invoice.exe', 'spec.pdf', 'invoice.exe.pdf'],
    ['Notes', 'Makefile', 'Notes'],
    ['photo.jpeg', 'photo.jpg', 'photo.jpeg'],
    ['Holiday.JPEG', 'photo.jpg', 'Holiday.JPEG'],
  ])('%s served as %s downloads as %s', (displayName, servedName, downloadName) => {
    expect(displayNameWithServedExtension(displayName, servedName)).toBe(downloadName);
  });
});
