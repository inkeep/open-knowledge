import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  currentCliCommandName,
  documentLinkHash,
  folderLinkHash,
  OPENKNOWLEDGE_BRAIN_MARKER,
  withoutDotSegments,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  findEnclosingBrainRoot,
  resolveLockDir,
  resolveUiInfo,
} from '@inkeep/openknowledge-server';
import {
  type OpenTargetOptions,
  type OpenTargetOutcome,
  openTargetFailureMessage,
  openTarget as openTargetReal,
} from '../utils/open-target.ts';
import {
  createRealDetectDeps,
  type DesktopAppTarget,
  type DetectResult,
  desktopAppTarget,
  detectDesktop,
} from './desktop-dispatch.ts';

export interface OpenOptions {
  brain?: string;
}

export type OpenTarget =
  | { readonly kind: 'doc'; readonly path: DocumentPath }
  | { readonly kind: 'folder'; readonly folderPath: string };

export interface OpenDeps {
  detectDesktopApp: () => DesktopAppTarget | null;
  resolveBaseUrl: (brainDir: string) => string | null;
  locate: (brainDir: string, name: string) => OpenTarget;
  openTarget: (
    target: string,
    options?: Pick<OpenTargetOptions, 'desktopBundlePath'>,
  ) => Promise<OpenTargetOutcome>;
  findAncestorBrain: (brainDir: string) => string | null;
  isBrainRoot: (dir: string) => boolean;
  enclosingBrain: (dir: string) => string | null;
  log: (message: string) => void;
  error: (message: string) => void;
}

export function createRealOpenDeps(
  detect: () => DetectResult = () => detectDesktop(createRealDetectDeps()),
): OpenDeps {
  return {
    detectDesktopApp: () => desktopAppTarget(detect()),
    resolveBaseUrl: (brainDir) => resolveUiInfo({ lockDir: resolveLockDir(brainDir) }).baseUrl,
    locate: (brainDir, name) => {
      const abs = join(brainDir, name);
      try {
        return statSync(abs).isDirectory()
          ? { kind: 'folder', folderPath: name }
          : { kind: 'doc', path: storedDocumentPath(name) };
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          process.stderr.write(
            `[openknowledge open] statSync failed for ${abs} (${code ?? 'unknown'}); treating as a doc\n`,
          );
        }
        return { kind: 'doc', path: storedDocumentPath(name) };
      }
    },
    openTarget: openTargetReal,
    findAncestorBrain: (brainDir) =>
      findEnclosingBrainRoot(dirname(resolve(brainDir)))?.rootPath ?? null,
    isBrainRoot: (dir) => findEnclosingBrainRoot(dir)?.distance === 0,
    enclosingBrain: (dir) => findEnclosingBrainRoot(resolve(dir))?.rootPath ?? null,
    log: (message) => process.stdout.write(`${message}\n`),
    error: (message) => process.stderr.write(`${message}\n`),
  };
}

function isUnsafeName(name: string): boolean {
  return name.startsWith('/') || name.includes('\\') || name.split('/').includes('..');
}

function noTargetError(deps: OpenDeps): number {
  deps.error(
    'No OpenKnowledge desktop app found and no UI is running. ' +
      `Install it from https://openknowledge.ai/download, or run \`${currentCliCommandName()} start\` to serve the editor, then retry.`,
  );
  return 1;
}

async function openAndReport(
  target: string,
  successMessage: string,
  brainDir: string,
  isBrain: boolean,
  deps: OpenDeps,
  desktopBundlePath?: string,
): Promise<number> {
  const outcome = await deps.openTarget(target, desktopBundlePath ? { desktopBundlePath } : {});
  if (!outcome.ok) {
    deps.error(`Could not open ${target}: ${openTargetFailureMessage(outcome)}.`);
    return 1;
  }
  deps.log(successMessage);
  if (!isBrain) {
    deps.log(`Working directory: ${brainDir} (not an OpenKnowledge brain).`);
    return 0;
  }
  deps.log(`Brain: ${brainDir}`);
  const ancestor = deps.findAncestorBrain(brainDir);
  if (ancestor !== null) {
    deps.log(
      `Note: this brain (${brainDir}) is nested inside another OpenKnowledge brain at ${ancestor}. ` +
        'Pass --brain to choose explicitly.',
    );
  }
  return 0;
}

export async function runOpen(name: string, options: OpenOptions, deps: OpenDeps): Promise<number> {
  const explicitBrain = options.brain !== undefined;
  const cwdBrain = explicitBrain ? null : deps.enclosingBrain(process.cwd());
  const brainDir = resolve(options.brain ?? cwdBrain ?? process.cwd());
  const isBrain = explicitBrain || cwdBrain !== null;
  const cleanName = withoutDotSegments(name.replace(/\/+$/, ''));

  if (explicitBrain && !deps.isBrainRoot(brainDir)) {
    deps.error(
      `Cannot open with --brain ${brainDir}: no ${OPENKNOWLEDGE_BRAIN_MARKER} there, so it is not an OpenKnowledge brain.`,
    );
    return 1;
  }

  if (!cleanName) {
    deps.error('Nothing to open: pass a doc or folder path.');
    return 1;
  }

  if (isUnsafeName(cleanName)) {
    deps.error(
      `Invalid name "${cleanName}": must be a relative path with no '..' segments, leading '/', or backslashes.`,
    );
    return 1;
  }

  const target: OpenTarget = /\/+$/.test(name)
    ? { kind: 'folder', folderPath: cleanName }
    : deps.locate(brainDir, cleanName);

  const desktopApp = deps.detectDesktopApp();
  if (target.kind === 'folder') {
    if (desktopApp) {
      const deepLink = `${desktopApp.protocolScheme}://open?${desktopApp.brainField}=${encodeURIComponent(
        brainDir,
      )}&folder=${encodeURIComponent(target.folderPath)}`;
      return openAndReport(
        deepLink,
        `Opening folder ${cleanName} in the OpenKnowledge desktop app.`,
        brainDir,
        isBrain,
        deps,
        desktopApp.bundlePath,
      );
    }
    const baseUrl = deps.resolveBaseUrl(brainDir);
    if (baseUrl) {
      const url = `${baseUrl}/${folderLinkHash(target.folderPath)}`;
      return openAndReport(
        url,
        `Opening folder ${cleanName} in your browser: ${url}`,
        brainDir,
        isBrain,
        deps,
      );
    }
    return noTargetError(deps);
  }

  if (desktopApp) {
    const deepLink = `${desktopApp.protocolScheme}://open?${desktopApp.brainField}=${encodeURIComponent(
      brainDir,
    )}&path=${encodeURIComponent(target.path)}`;
    return openAndReport(
      deepLink,
      `Opening ${cleanName} in the OpenKnowledge desktop app.`,
      brainDir,
      isBrain,
      deps,
      desktopApp.bundlePath,
    );
  }
  const baseUrl = deps.resolveBaseUrl(brainDir);
  if (baseUrl) {
    const url = `${baseUrl}/${documentLinkHash(target.path)}`;
    return openAndReport(
      url,
      `Opening ${cleanName} in your browser: ${url}`,
      brainDir,
      isBrain,
      deps,
    );
  }
  return noTargetError(deps);
}
