import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { hashFromFolderPath } from '../../src/lib/doc-hash';
import { type ApiHelpers, expect, test } from './_helpers';

type FaultControl = {
  expectedHash: string;
  calls: number;
  dispatches: number;
  injected: boolean;
  oldURL: string | null;
  newURL: string | null;
  restoration: 'pending' | 'restored' | 'not-owned';
  restore: () => void;
};

function testId(): string {
  return randomUUID().slice(0, 8);
}

function editorTabButtons(page: Page, label: string): Locator {
  return page.getByRole('main').getByRole('button', { name: label, exact: true });
}

function sidebarTreeItem(page: Page, label: string): Locator {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: label, exact: true });
}

function editorTabChrome(tabButton: Locator): Locator {
  return tabButton.locator('xpath=ancestor::div[@aria-roledescription="sortable"][1]');
}

async function installHashSyncFault(page: Page, expectedHash: string): Promise<void> {
  await page.evaluate((targetHash) => {
    const diagnosticWindow = window as Window & { __okHashSyncFaultControl?: FaultControl };
    const originalPushState = window.history.pushState;
    let wrappedPushState: History['pushState'];
    const control: FaultControl = {
      expectedHash: targetHash,
      calls: 0,
      dispatches: 0,
      injected: false,
      oldURL: null,
      newURL: null,
      restoration: 'pending',
      restore: () => {
        if (window.history.pushState !== wrappedPushState) {
          if (control.restoration === 'pending') control.restoration = 'not-owned';
          return;
        }
        window.history.pushState = originalPushState;
        control.restoration = 'restored';
      },
    };
    wrappedPushState = function (this: History, ...args: Parameters<History['pushState']>) {
      const oldURL = window.location.href;
      const result = Reflect.apply(originalPushState, this, args);
      if (control.injected || window.location.hash !== targetHash) return result;
      control.calls += 1;
      control.injected = true;
      control.oldURL = oldURL;
      control.newURL = window.location.href;
      control.restore();
      control.dispatches += 1;
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: control.newURL }));
      return result;
    };
    window.history.pushState = wrappedPushState;
    Object.defineProperty(diagnosticWindow, '__okHashSyncFaultControl', {
      configurable: true,
      value: control,
    });
  }, expectedHash);
}

async function readFaultControl(page: Page, restore: boolean) {
  return page.evaluate((shouldRestore) => {
    const diagnosticWindow = window as Window & { __okHashSyncFaultControl?: FaultControl };
    const control = diagnosticWindow.__okHashSyncFaultControl;
    if (!control) return { status: 'unavailable', calls: 0, dispatches: 0 };
    if (shouldRestore) control.restore();
    const snapshot = {
      status: 'captured',
      expectedHash: control.expectedHash,
      calls: control.calls,
      dispatches: control.dispatches,
      injected: control.injected,
      oldURL: control.oldURL,
      newURL: control.newURL,
      restoration: control.restoration,
    };
    if (shouldRestore && diagnosticWindow.__okHashSyncFaultControl === control) {
      delete diagnosticWindow.__okHashSyncFaultControl;
    }
    return snapshot;
  }, restore);
}

async function runFaultControlCase(
  page: Page,
  api: ApiHelpers,
  kind: 'document' | 'folder',
): Promise<void> {
  const id = testId();
  const folder = `hash-fault-${id}`;
  const baseDoc = kind === 'document' ? `${folder}/base-${id}` : `base-${id}`;
  const targetDoc = `${folder}/${kind === 'document' ? `bar-${id}` : `nested-${id}`}`;
  const baseLabel = `${baseDoc}.mdx`;
  const targetLabel = kind === 'document' ? `${targetDoc}.mdx` : `${folder}/`;
  const targetRow = kind === 'document' ? `bar-${id}.mdx` : folder;
  const targetHash = kind === 'document' ? `#/${targetDoc}.mdx` : hashFromFolderPath(folder);

  try {
    await api.seedDocs([
      { name: `${baseDoc}.mdx`, markdown: `# Base ${id}` },
      { name: `${targetDoc}.mdx`, markdown: `# Target ${id}` },
    ]);
    await page.goto(`/#/${baseDoc}.mdx`);

    const baseTabs = editorTabButtons(page, baseLabel);
    await expect(baseTabs).toHaveCount(1, { timeout: 10_000 });
    await expect(editorTabChrome(baseTabs.first())).toHaveAttribute('data-active-tab', 'true');
    await expect(editorTabChrome(baseTabs.first())).not.toHaveAttribute('data-preview-tab');

    await installHashSyncFault(page, targetHash);
    await sidebarTreeItem(page, targetRow).click();
    await expect(page).toHaveURL(new RegExp(`${targetHash}$`));

    const control = await readFaultControl(page, false);
    expect(control).toMatchObject({
      status: 'captured',
      expectedHash: targetHash,
      calls: 1,
      dispatches: 1,
      injected: true,
    });

    const targetTabs = editorTabButtons(page, targetLabel);
    const targetChrome = editorTabChrome(targetTabs.first());
    await expect(baseTabs).toHaveCount(1);
    await expect(targetTabs).toHaveCount(1);
    await expect(targetChrome).toHaveAttribute('data-active-tab', 'true');
    await expect(targetChrome).toHaveAttribute('data-preview-tab', 'true');

    if (kind === 'document') {
      await targetTabs.dblclick();
      await expect(targetChrome).not.toHaveAttribute('data-preview-tab');
      await expect(page.getByRole('main').getByTestId('editor-tab-rename-input')).toHaveCount(0);
    }
  } finally {
    let metadata: Record<string, unknown>;
    try {
      metadata = await readFaultControl(page, true);
    } catch (error) {
      metadata = { status: 'snapshot-failed', error: String(error) };
    }
    try {
      await test.info().attach(`hash-sync-fault-control-${kind}.json`, {
        body: JSON.stringify(metadata, null, 2),
        contentType: 'application/json',
      });
    } catch {}
  }
}

test('synthetic duplicate-hash fault control preserves a document preview', async ({
  page,
  api,
}) => {
  await runFaultControlCase(page, api, 'document');
});

test('synthetic duplicate-hash fault control preserves a folder preview', async ({ page, api }) => {
  await runFaultControlCase(page, api, 'folder');
});
