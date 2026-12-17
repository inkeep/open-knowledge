import type {
  CloudAssetRoot,
  CloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { daemonFileActions } from '@/lib/daemon-upload-actions';
import { installDesktopCloudHost } from '@/lib/desktop-cloud-host.test-helper';
import { fileStatus } from '@/lib/file-status';
import { exposedAccessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetUploadPlaceholder } from './AssetUploadPlaceholder';
import { FileStatusCard } from './file-status-card';

afterEach(cleanup);

const failed = (root: CloudAssetRoot, reason: CloudFolderStuckReason) =>
  ({ kind: 'failed', relPath: 'docs/photo.png', root, reason }) as const;

test.each([
  [{ kind: 'uploading' }, 'Uploading', null, 'loader-circle'],
  [{ kind: 'retrying' }, 'Uploading', "It's trying again on its own.", 'loader-circle'],
  [
    { kind: 'waiting-for-connection' },
    'Waiting to upload',
    'It uploads once the cloud can be reached.',
    'clock',
  ],
  [
    { kind: 'pending-rename' },
    'Rename waiting',
    'The new name reaches the brain once the cloud can be reached.',
    'clock',
  ],
  [
    { kind: 'storage-full' },
    'Waiting to upload',
    "The cloud is out of storage. It uploads once there's room.",
    'clock',
  ],
  [
    { kind: 'storage-quota' },
    'Waiting to upload',
    "A storage limit has been reached. It uploads once there's room.",
    'clock',
  ],
  [{ kind: 'cloud-outdated' }, 'Waiting to upload', 'The cloud needs an update first.', 'clock'],
] as const)(
  'a %j file that needs nothing shows one line and its sentence on hover',
  async (view, title, sentence, icon) => {
    renderWithI18n(
      <BaseTooltipProvider>
        <p>Elsewhere on the page</p>
        <p>
          <AssetUploadPlaceholder view={view} fileName="photo.png" />
        </p>
      </BaseTooltipProvider>,
    );
    await userEvent.hover(screen.getByText('Elsewhere on the page'));
    const statusName = `photo.png, ${title}`;
    const strip = screen.getByRole('status', { name: statusName });
    const card = renderWithI18n(<FileStatusCard state={view} fileName="photo.png" />);
    const heading = within(card.container).getByRole('heading', { name: title });
    const cardDescription = card.container.querySelector('[data-slot="notice-description"]');
    expect(cardDescription?.textContent ?? null).toBe(sentence);
    expect(strip.querySelector('[data-slot="notice-title"]')?.textContent).toBe(
      heading.textContent,
    );
    expect(strip.innerText.trim()).toBe(title);
    expect(strip.getAttribute('data-upload-state')).toBe(view.kind);
    expect(strip.querySelector('h1,h2,h3,h4,h5,h6,p,div,section')).toBeNull();
    expect(strip.querySelector(`svg.lucide-${icon}[aria-hidden="true"]`)).toBeVisible();
    expect(within(strip).queryByRole('progressbar')).toBeNull();
    expect(within(strip).queryByRole('button')).toBeNull();
    card.unmount();
    const statuses = (await exposedAccessibilityNodes()).filter(
      (node) => node.role?.value === 'status',
    );
    expect(statuses.map((node) => [node.name?.value, node.description?.value ?? null])).toEqual([
      [statusName, sentence],
    ]);
    if (sentence === null) return;
    await userEvent.hover(strip);
    await expect.element(page.getByRole('tooltip')).toHaveTextContent(sentence);
  },
);

test.each([
  [failed('folder', 'too-large'), "Couldn't sync photo.png", 'This file is too large to upload'],
  [
    { kind: 'unfinished' },
    "Couldn't finish uploading photo.png",
    'Upload it again to keep it in the brain.',
  ],
] as const)(
  'a %j file the person must act on says why on its line',
  async (view, title, sentence) => {
    renderWithI18n(
      <p>
        <AssetUploadPlaceholder view={view} fileName="photo.png" />
      </p>,
    );
    const strip = screen.getByRole('status', { name: title });
    const card = renderWithI18n(<FileStatusCard state={view} fileName="photo.png" />);
    const heading = within(card.container).getByRole('heading', { name: title });
    const stripTitle = strip.querySelector<HTMLElement>('[data-slot="notice-title"]');
    expect(stripTitle).toBeVisible();
    expect(stripTitle?.textContent).toBe(heading.textContent);
    expect(stripTitle?.querySelector('[data-slot="entity-name"]')?.textContent).toBe('photo.png');
    const description = strip.querySelector('[data-slot="notice-description"]');
    expect(description).toBeVisible();
    expect(description?.textContent).toBe(sentence);
    expect(description?.textContent).toBe(
      card.container.querySelector('[data-slot="notice-description"]')?.textContent,
    );
    expect(strip.querySelector('h1,h2,h3,h4,h5,h6,p,div,section')).toBeNull();
    expect(strip.querySelector('svg.lucide-circle-alert.text-destructive')).toBeVisible();
    expect(within(strip).queryByRole('progressbar')).toBeNull();
    card.unmount();
    const nodes = await exposedAccessibilityNodes();
    expect(
      nodes.filter((node) => node.role?.value === 'status').map((node) => node.name?.value),
    ).toEqual([title]);
    expect(nodes.map((node) => node.name?.value)).not.toContain('Loading');
  },
);

test('sending progress is inline, and only the sending file can be cancelled', async () => {
  const cancel = vi.fn();
  const local = { bytesSent: 3, totalBytes: 12, completing: false, cancel };
  const renderProgress = (completing: boolean) => (
    <p>
      <AssetUploadPlaceholder
        view={{ kind: 'uploading', local: { ...local, completing } }}
        fileName="photo.png"
      />
    </p>
  );
  const ui = renderWithI18n(renderProgress(false));
  const strip = screen.getByRole('status', { name: 'photo.png, Uploading' });
  const bar = within(strip).getByRole('progressbar', { name: 'Upload progress' });
  expect(bar.getAttribute('aria-valuenow')).toBe('25');
  expect(bar.getAttribute('aria-valuemin')).toBe('0');
  expect(bar.getAttribute('aria-valuemax')).toBe('100');
  expect(bar.getAttribute('aria-valuetext')).toBe('25%');
  const button = within(strip).getByRole('button', { name: 'Cancel upload of photo.png' });
  expect(button.textContent).toBe('Cancel');
  const nodes = await exposedAccessibilityNodes();
  expect(
    nodes.filter((node) => node.role?.value === 'status').map((node) => node.name?.value),
  ).toEqual(['photo.png, Uploading']);
  expect(nodes.map((node) => node.name?.value)).not.toContain('Loading');
  expect(
    nodes.filter((node) => node.role?.value === 'button').map((node) => node.name?.value),
  ).toContain('Cancel upload of photo.png');
  await userEvent.click(button);
  expect(cancel).toHaveBeenCalledOnce();
  expect(strip.querySelector('div, p, h2')).toBeNull();
  ui.rerender(renderProgress(true));
  expect(bar.getAttribute('aria-valuenow')).toBe('100');
  expect(within(strip).queryByRole('button')).toBeNull();
  expect(within(strip).getByText('Uploading')).toBeVisible();
});

test('the live status stays in place as the file moves through its states', () => {
  const view = renderWithI18n(
    <AssetUploadPlaceholder fileName="photo.png" view={{ kind: 'waiting-for-connection' }} />,
  );
  const before = screen.getByRole('status', { name: 'photo.png, Waiting to upload' });
  view.rerender(<AssetUploadPlaceholder fileName="photo.png" view={{ kind: 'uploading' }} />);
  expect(screen.getByRole('status', { name: 'photo.png, Uploading' })).toBe(before);
  view.rerender(<AssetUploadPlaceholder fileName="photo.png" view={{ kind: 'unfinished' }} />);
  expect(screen.getByRole('status', { name: "Couldn't finish uploading photo.png" })).toBe(before);
  expect(within(before).getByText('Upload it again to keep it in the brain.')).toBeVisible();
});

test.each([
  ['darwin', 'Reveal in Finder'],
  ['win32', 'Reveal in File Explorer'],
  ['linux', 'Open containing folder'],
  [null, 'Show in folder'],
] as const)('the reveal label matches the %s host', (platform, label) => {
  if (platform !== null) {
    const host = installDesktopCloudHost({ bound: true, platform });
    onTestFinished(host.uninstall);
  }
  renderWithI18n(
    <AssetUploadPlaceholder fileName="photo.png" view={failed('folder', 'unsupported-file')} />,
  );
  const buttons = screen.getAllByRole('button');
  expect(buttons.map((button) => button.textContent)).toEqual(['Remove', label, 'Try again']);
  expect(buttons.map((button) => button.getAttribute('data-variant'))).toEqual([
    'ghost',
    'ghost',
    'outline',
  ]);
  expect(buttons[1]).toHaveAccessibleName(`${label}: photo.png`);
  expect(buttons[1].querySelector('svg.lucide-arrow-up-right')).toBeVisible();
  expect(buttons[2]).toHaveAccessibleName('Try again: photo.png');
  expect(buttons[2].querySelector('svg.lucide-rotate-cw')).toBeVisible();
  const card = renderWithI18n(
    <FileStatusCard fileName="photo.png" state={failed('folder', 'unsupported-file')} />,
  );
  expect(
    within(card.container)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent),
  ).toEqual([label, 'Try again']);
});

test.each([
  ['unsupported-file', 'Try again'],
  ['name-refused', 'Try again'],
  ['lost-access', 'Try again'],
  ['cloud-removed-by-member', 'Upload again'],
  ['cloud-folder-deleted', 'Upload again'],
  ['cloud-copy-damaged', 'Download again'],
  ['cloud-redirected', 'Download again'],
  ['not-uploader', 'Upload with this account'],
  ['local-copy-damaged', null],
] as const)(
  'a staged file held for %s offers only the available recovery actions',
  (reason, retry) => {
    renderWithI18n(
      <AssetUploadPlaceholder fileName="photo.png" view={failed('staging', reason)} />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(
      retry ? ['Remove', retry] : ['Remove'],
    );
    expect(buttons[0].getAttribute('data-variant')).toBe('ghost');
    if (retry) {
      expect(buttons[1]).toHaveAccessibleName(`${retry}: photo.png`);
      expect(buttons[1].getAttribute('data-variant')).toBe('outline');
      expect(buttons[1].querySelector('svg.lucide-rotate-cw')).toBeVisible();
    }
  },
);

test.each([
  [
    'staging',
    'name-refused',
    "The cloud won't accept this file's name. Remove it and add it again with a different name.",
  ],
  ['folder', 'name-refused', "The cloud won't accept this file's name. Rename it to sync it"],
  [
    'staging',
    'lost-access',
    'This account cannot add files to this brain. Sign in again, or ask a brain Owner or Editor for edit access.',
  ],
] as const)('the %s file held for %s explains how to recover', (root, reason, sentence) => {
  renderWithI18n(<AssetUploadPlaceholder fileName="photo.png" view={failed(root, reason)} />);
  expect(
    within(screen.getByRole('status', { name: "Couldn't sync photo.png" })).getByText(sentence),
  ).toBeVisible();
});

test.each([
  [false, /Edit it to try again/],
  [true, null],
] as const)(
  'a rejected folder file whose cloud copy is kept (%s) is marked failed, and only a new file is asked for an edit',
  (cloudCopyKept, sentence) => {
    const [state] = fileStatus({
      daemon: {
        kind: 'status',
        relPath: 'docs/photo.png',
        root: 'folder',
        status: cloudCopyKept
          ? { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true }
          : { kind: 'held', reason: 'cloud-rejected' },
      },
    });
    expect(state?.kind).toBe('failed');
    if (state?.kind !== 'failed') return;
    const card = renderWithI18n(<FileStatusCard fileName="photo.png" state={state} />);
    expect(
      within(card.container).getByRole('heading', { name: "Couldn't sync photo.png" }),
    ).toBeVisible();
    const description = card.container.querySelector('[data-slot="notice-description"]');
    if (sentence === null) {
      expect(card.container.textContent).not.toMatch(/edit|report/i);
      expect(description).toBeNull();
    } else expect(description?.textContent).toMatch(sentence);
  },
);

test.for([
  [false, ['retry', 'remove', 'reveal']],
  [true, ['retry', 'reveal']],
] as const)(
  'a rejected folder file offers Remove only when no cloud copy is kept (kept %s)',
  ([cloudCopyKept, actions]) => {
    expect(daemonFileActions('folder', 'cloud-rejected', cloudCopyKept)).toEqual(actions);
  },
);
