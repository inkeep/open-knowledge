import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  DESKTOP_CLOUD_PATH_DOWNLOAD,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { openMarkdownLink } from './markdown-link-destination';

function showCloudBrain(): string[] {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  const opened: string[] = [];
  const open = vi.spyOn(window, 'open').mockImplementation((url) => {
    opened.push(String(url));
    return null;
  });
  onTestFinished(() => open.mockRestore());
  return opened;
}

describe('Open a Markdown link in a desktop window showing a Cloud brain', () => {
  test('an absolute download link opens with its fragment', () => {
    const opened = showCloudBrain();

    openMarkdownLink(
      {
        kind: 'external',
        url: `${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=exports%2Fdeck.zip#part=2`,
      },
      { documentPath: 'notes', newTab: false },
    );

    expect(opened).toEqual([`${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=exports%2Fdeck.zip#part=2`]);
  });

  test('a link to another server opens as written', () => {
    const opened = showCloudBrain();

    openMarkdownLink(
      { kind: 'external', url: 'https://files.example.com/brochure.zip#top' },
      { documentPath: 'notes', newTab: false },
    );

    expect(opened).toEqual(['https://files.example.com/brochure.zip#top']);
  });
});
