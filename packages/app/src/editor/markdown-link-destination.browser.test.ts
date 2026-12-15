import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  DESKTOP_CLOUD_BRAIN_ID,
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
  test('a retired asset query link of the shown brain opens the file from the path download route, keeping its fragment', () => {
    const opened = showCloudBrain();

    openMarkdownLink(
      {
        kind: 'external',
        url: `https://cloud.example/brains/${DESKTOP_CLOUD_BRAIN_ID}/api/asset?path=exports%2Fdeck.zip#part=2`,
      },
      { docName: 'notes', newTab: false },
    );

    expect(opened).toEqual([`${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=exports%2Fdeck.zip#part=2`]);
  });

  test('a link to another server opens as written', () => {
    const opened = showCloudBrain();

    openMarkdownLink(
      { kind: 'external', url: 'https://files.example.com/brochure.zip#top' },
      { docName: 'notes', newTab: false },
    );

    expect(opened).toEqual(['https://files.example.com/brochure.zip#top']);
  });
});
