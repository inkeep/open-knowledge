import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import {
  currentDesktopProduct,
  ISOLATED_PROFILE,
} from '@inkeep/openknowledge-core/constants/product';
import {
  backgroundHostPaths,
  inspectGatewayOwner,
  isProcessAlive,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import {
  type FileLockConstructor,
  type IgnoredConfigFolderLine,
  moveRetiredHomesOnceFree,
  ownerLockClaimer,
  type RetiredHomeHolder,
  type RetiredHomesReport,
  retiredHomesBlockStart,
  retireRetiredHomeServers,
} from '@inkeep/openknowledge-server/retired-home-move';
import { app, dialog } from 'electron';
import { resolveDesktopLocaleForPushed } from './boot-locale.ts';
import { createMenuTranslator, resolveMenuCatalogDir } from './main-i18n.ts';
import type { MenuTranslator } from './menu-translator.ts';

const DRAIN_TIMEOUT_MS = 20_000;
const EXIT_POLL_MS = 50;

async function drainRetiredHost(home: string, retiredHome: string): Promise<void> {
  const paths = backgroundHostPaths({ userHomeDirName: basename(retiredHome) }, home);
  const owner = await inspectGatewayOwner(paths, {
    client: 'app',
    version: app.getVersion(),
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
    allowOlderProtocolForDrain: true,
  });
  if (owner.kind !== 'owner' && owner.kind !== 'older-owner') return;
  const { control } = owner;
  const pid = control.hello.pid;
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  try {
    await control.request('drain', {}, { timeoutMs: DRAIN_TIMEOUT_MS });
  } catch {}
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
  }
  control.close();
}

function translator(): MenuTranslator {
  return createMenuTranslator(
    resolveMenuCatalogDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
    }),
    resolveDesktopLocaleForPushed('system', {
      preferredSystemLanguages: () => app.getPreferredSystemLanguages(),
      env: process.env,
    }),
    ({ locale }) =>
      process.stderr.write(`The ${locale} catalog is unreadable; this message is in English.\n`),
  );
}

function holderLine(holder: RetiredHomeHolder): string {
  switch (holder.kind) {
    case 'background-host':
      return holder.pid === null ? holder.home : `${holder.pid}: ${holder.home}`;
    case 'server':
      return `${holder.pid}: ${holder.folder}`;
    case 'unverified-registry':
      return holder.registry;
  }
}

function refuseStart(report: RetiredHomesReport, appName: string): void {
  const t = translator();
  const failed = report.homes.find((move) => move.kind === 'failed');
  const detail = report.needsStable
    ? t(NATIVE_MENU_LABELS.ossNeedsStable)
    : report.holders.length > 0
      ? [
          t(NATIVE_MENU_LABELS.retiredHomeHeldDetail, { appName }),
          ...report.holders.map(holderLine),
        ].join('\n\n')
      : t(NATIVE_MENU_LABELS.retiredHomeFailedDetail, {
          appName,
          code: failed?.kind === 'failed' ? failed.code : 'unknown',
        });
  dialog.showMessageBoxSync({
    type: 'warning',
    message: t(NATIVE_MENU_LABELS.retiredHomeHeldTitle, { appName }),
    detail,
    buttons: [t(NATIVE_MENU_LABELS.roleQuitGeneric)],
  });
}

async function reportIgnoredConfigFolders(
  lines: readonly IgnoredConfigFolderLine[],
): Promise<void> {
  const t = translator();
  for (const line of lines) {
    await dialog.showMessageBox({
      type: 'info',
      message: t(NATIVE_MENU_LABELS.ignoredConfigFolderTitle),
      detail: t(NATIVE_MENU_LABELS.ignoredConfigFolderDetail, {
        gitignore: line.gitignore,
        line: line.line,
        text: line.text,
      }),
    });
  }
}

function loadFileLock(): FileLockConstructor | null {
  try {
    return (
      createRequire(import.meta.url)(
        '@inkeep/openknowledge-native-config',
      ) as typeof import('@inkeep/openknowledge-native-config')
    ).FileLock;
  } catch {
    return null;
  }
}

export async function settleRetiredHomesBeforeStart(): Promise<boolean> {
  if (ISOLATED_PROFILE) return true;
  const home = homedir();
  const appName = currentDesktopProduct().productName;
  const claimHostOwnerLock = ownerLockClaimer(loadFileLock());
  let report = await moveRetiredHomesOnceFree({ home, claimHostOwnerLock });
  const hosts = report.holders.flatMap((holder) =>
    holder.kind === 'background-host' ? [holder.home] : [],
  );
  if (hosts.length > 0) {
    for (const retiredHome of hosts) await drainRetiredHost(home, retiredHome);
    report = await moveRetiredHomesOnceFree({ home, claimHostOwnerLock });
  }
  if (report.holders.some((holder) => holder.kind === 'server')) {
    await retireRetiredHomeServers(report.holders, home);
    report = await moveRetiredHomesOnceFree({ home, claimHostOwnerLock });
  }
  if (retiredHomesBlockStart(report)) {
    void app.whenReady().then(() => {
      refuseStart(report, appName);
      app.exit(1);
    });
    return false;
  }
  if (report.homes.some((move) => move.kind !== 'none') || report.setAside.length > 0) {
    const { getLogger } = await import('./desktop-logger.ts');
    getLogger('retired-home').info(
      { homes: report.homes, setAside: report.setAside, folders: report.folders },
      'moved the homes and config folders the earlier version used',
    );
  }
  const ignored = report.folders.flatMap((folder) => folder.ignoredBy ?? []);
  if (ignored.length > 0) void app.whenReady().then(() => reportIgnoredConfigFolders(ignored));
  return true;
}
