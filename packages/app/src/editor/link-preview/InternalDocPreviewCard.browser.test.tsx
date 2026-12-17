import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { InternalDocPreviewCard } from './InternalDocPreviewCard';
import type { InternalDocPreview } from './internal-doc-preview.ts';

const now = Date.parse('2026-06-17T12:00:00Z');
beforeEach(({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(now);
});

const DAY_MS = 86_400_000;
function daysAgoIso(days: number): string {
  return new Date(now - days * DAY_MS).toISOString();
}

const fullPreview: InternalDocPreview = {
  documentPath: 'guides/install',
  title: 'Install guide',
  folderPath: 'guides',
  lastEditedAt: daysAgoIso(3),
  tags: ['setup', 'onboarding'],
  backlinkCount: 2,
  excerpt: 'Install the CLI and run open-knowledge start to boot the server.',
};

function slot(container: HTMLElement, name: string): HTMLElement | null {
  return container.querySelector(`[data-slot="internal-doc-preview-${name}"]`);
}

describe('InternalDocPreviewCard — resolved doc fields', () => {
  test('renders title, folder, tags, excerpt, backlink count, and edited time', () => {
    const { container } = renderWithI18n(<InternalDocPreviewCard preview={fullPreview} />);
    expect(screen.getByText('Install guide')).toBeTruthy();
    expect(slot(container, 'folder')?.textContent).toContain('guides');
    expect(screen.getByText('setup')).toBeTruthy();
    expect(screen.getByText('onboarding')).toBeTruthy();
    expect(slot(container, 'excerpt')?.textContent).toContain('Install the CLI');
    const meta = slot(container, 'meta')?.textContent ?? '';
    expect(meta).toContain('2 backlinks');
    expect(meta).toContain('ago');
  });

  test('a single backlink uses the singular form', () => {
    const { container } = renderWithI18n(
      <InternalDocPreviewCard preview={{ ...fullPreview, backlinkCount: 1 }} />,
    );
    expect(slot(container, 'meta')?.textContent).toContain('1 backlink');
    expect(slot(container, 'meta')?.textContent).not.toContain('1 backlinks');
  });
});

describe('InternalDocPreviewCard — progressive omission', () => {
  test('does not show an edit age for an unknown timestamp represented by the epoch', () => {
    const { container } = renderWithI18n(
      <InternalDocPreviewCard
        preview={{ ...fullPreview, lastEditedAt: new Date(0).toISOString(), backlinkCount: 1 }}
      />,
    );
    expect(slot(container, 'meta')?.textContent).toContain('1 backlink');
    expect(slot(container, 'meta')?.textContent).not.toContain('Edited');
  });

  test('omits excerpt, tags, and backlink count while their reads are unresolved', () => {
    const preview: InternalDocPreview = {
      documentPath: 'guides/install',
      title: 'Install guide',
      folderPath: 'guides',
      lastEditedAt: daysAgoIso(1),
    };
    const { container } = renderWithI18n(<InternalDocPreviewCard preview={preview} />);
    expect(screen.getByText('Install guide')).toBeTruthy();
    expect(slot(container, 'folder')).toBeTruthy();
    expect(slot(container, 'tags')).toBeNull();
    expect(slot(container, 'excerpt')).toBeNull();
    expect(slot(container, 'empty')).toBeNull();
    expect(slot(container, 'meta')?.textContent ?? '').not.toContain('backlink');
  });

  test('an empty body shows the "No excerpt" affordance, not an excerpt', () => {
    const { container } = renderWithI18n(
      <InternalDocPreviewCard preview={{ ...fullPreview, excerpt: '' }} />,
    );
    expect(slot(container, 'excerpt')).toBeNull();
    expect(slot(container, 'empty')?.textContent).toContain('No excerpt');
  });

  test('an empty tags array omits the tags row', () => {
    const { container } = renderWithI18n(
      <InternalDocPreviewCard preview={{ ...fullPreview, tags: [] }} />,
    );
    expect(slot(container, 'tags')).toBeNull();
  });

  test('a root-level doc (no folder) omits the folder row', () => {
    const { container } = renderWithI18n(
      <InternalDocPreviewCard preview={{ ...fullPreview, folderPath: null }} />,
    );
    expect(slot(container, 'folder')).toBeNull();
    expect(screen.getByText('Install guide')).toBeTruthy();
  });
});
