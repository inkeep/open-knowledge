import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  ISOLATED_PROFILE,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import type {
  FileLockConstructor,
  IgnoredConfigFolderLine,
  RetiredHomeHolder,
  RetiredHomesReport,
} from '@inkeep/openknowledge-server/retired-home-move';

import { mainRootOptionLength } from './main-root-options.ts';

const NO_HOME_ARGUMENTS: ReadonlySet<string> = new Set(['--version', '-V', '--help', '-h', 'help']);

function describeHolder(holder: RetiredHomeHolder): string {
  switch (holder.kind) {
    case 'background-host':
      return holder.pid === null
        ? `the background process of the earlier version, using ${holder.home}`
        : `the background process (pid ${holder.pid}) of the earlier version, using ${holder.home}`;
    case 'server':
      return `a server of the earlier version (pid ${holder.pid}) for ${holder.folder}`;
    case 'unverified-registry':
      return `a process that may hold ${holder.registry}, which could not be read`;
  }
}

export function describeIgnoredConfigFolder(line: IgnoredConfigFolderLine): string {
  return `${line.gitignore} line ${line.line} (${line.text}) was added by an early OpenKnowledge version and now hides this brain's shared settings folder from Git. Remove that line to share the settings.`;
}

export function describeRetiredHomesReport(
  report: RetiredHomesReport,
  productName: string,
): { readonly refusal: string | null; readonly notices: readonly string[] } {
  if (report.needsStable)
    return {
      refusal:
        'Open OpenKnowledge Stable once to move your earlier data, then reopen OpenKnowledge-OSS.',
      notices: [],
    };
  const notices = [
    ...report.homes.flatMap((move) =>
      move.kind === 'moved' ? [`${productName} moved ${move.from} to ${move.to}.`] : [],
    ),
    ...report.setAside.map(
      (path) => `${productName} moved an April 2026 shadow store out of the way, to ${path}.`,
    ),
    ...report.folders.flatMap((folder) =>
      folder.ignoredBy === null ? [] : [describeIgnoredConfigFolder(folder.ignoredBy)],
    ),
  ];
  if (report.holders.length > 0) {
    return {
      refusal: `${productName} cannot move its saved data to this version while an earlier version is still running: ${report.holders.map(describeHolder).join('; ')}. Close the AI tools that use ${productName} and quit every other copy of ${productName}, then try again. Nothing was moved.`,
      notices,
    };
  }
  const failed = report.homes.find((move) => move.kind === 'failed');
  if (failed?.kind === 'failed') {
    return {
      refusal: `${productName} could not move ${failed.retired} to ${failed.home} (${failed.code}). Nothing was lost. Close the AI tools that use ${productName} and quit every other copy of ${productName}, then try again.`,
      notices,
    };
  }
  return { refusal: null, notices };
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function retiredHomesMayBePending(product: DesktopProduct): boolean {
  const home = homedir();
  const stable = DESKTOP_PRODUCTS.stable;
  const owners = product === stable ? [stable] : [stable, product];
  return (
    owners.some(
      (owner) =>
        !present(join(home, owner.userHomeDirName)) &&
        owner.retiredUserHomeDirNames.some((name) => present(join(home, name))),
    ) || present(join(home, stable.userHomeDirName, 'HEAD'))
  );
}

async function loadFileLock(): Promise<FileLockConstructor | null> {
  try {
    return (await import('@inkeep/openknowledge-native-config')).FileLock;
  } catch {
    return null;
  }
}

export async function settleRetiredHomesAtStart(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<boolean> {
  if (argv.length > 0 && argv.every((arg) => NO_HOME_ARGUMENTS.has(arg))) return true;
  if (argv.includes('--dry-run')) return true;
  let index = 0;
  for (
    let step = mainRootOptionLength(argv, index);
    step > 0;
    step = mainRootOptionLength(argv, index)
  )
    index += step;
  if (argv[index] === 'deinit') return true;
  let product: DesktopProduct;
  try {
    product = DESKTOP_PRODUCTS[resolveDesktopProductName()];
  } catch {
    return true;
  }
  if (ISOLATED_PROFILE) return true;
  if (product !== DESKTOP_PRODUCTS.oss && !retiredHomesMayBePending(product)) return true;
  const { moveRetiredHomesOnceFree, ownerLockClaimer, retireRetiredHomeServers } = await import(
    '@inkeep/openknowledge-server/retired-home-move'
  );
  const claimHostOwnerLock = ownerLockClaimer(await loadFileLock());
  let report = await moveRetiredHomesOnceFree({ product, claimHostOwnerLock });
  if (report.holders.length > 0 && report.holders.every((holder) => holder.kind === 'server')) {
    await retireRetiredHomeServers(report.holders);
    report = await moveRetiredHomesOnceFree({ product, claimHostOwnerLock });
  }
  const { refusal, notices } = describeRetiredHomesReport(report, product.productName);
  for (const notice of notices) write(notice);
  if (refusal === null) return true;
  write(refusal);
  process.exitCode = 1;
  return false;
}
