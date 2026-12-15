import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isMarkdownDocFile, isTextDocumentBareName } from '@inkeep/openknowledge-core';
import { ACP_REGISTRY_RUNTIME_DIRECTORY, isAcpRegistryCachePath } from './acp-registry-runtime.ts';

const RUNTIME_DIRECTORIES = new Set(['.git', '.openknowledge/local']);
const PAGE_EXTENSION = /\.(md|mdx)$/i;
function storedPagePath(path: string): string {
  const name = path.replace(/\.(md|mdx)$/i, '');
  if (path.toLowerCase().endsWith('.mdx')) return `${name}.mdx`;
  if (path.toLowerCase().endsWith('.md')) return `${name}.md`;
  return isMarkdownDocFile(name) || isTextDocumentBareName(name) ? `${name}.md` : path;
}

function inventory(contentDir: string): Set<string> {
  const paths = new Set<string>();
  function visit(folder: string): void {
    for (const entry of readdirSync(join(contentDir, folder), { withFileTypes: true })) {
      const path = posix.join(folder, entry.name);
      if (RUNTIME_DIRECTORIES.has(path)) continue;
      if (entry.isFile() && isAcpRegistryCachePath(path)) continue;
      if (path !== ACP_REGISTRY_RUNTIME_DIRECTORY || !entry.isDirectory()) paths.add(path);
      if (entry.isDirectory()) visit(path);
    }
  }
  visit('');
  return paths;
}

export function trackWorkerContent(contentDir: string) {
  const allowed = inventory(contentDir);
  function createdPath(path: string): void {
    if (posix.isAbsolute(path) || path.split('/').some((part) => part === '..' || part === '')) {
      throw new Error(`Invalid worker content path: ${path}`);
    }
    for (let current = path; current !== '.'; current = posix.dirname(current)) {
      allowed.add(current);
    }
  }
  return {
    snapshot: () => inventory(contentDir),
    allowNewPaths(before: ReadonlySet<string>, after: ReadonlySet<string>): void {
      for (const path of after) {
        if (!before.has(path)) createdPath(path);
      }
    },
    createdPath,
    copiedPath(from: string, to: string): void {
      const fromExtension = PAGE_EXTENSION.exec(from)?.[0] ?? '';
      const toExtension = PAGE_EXTENSION.exec(to)?.[0] ?? '';
      const fromStem = from.slice(0, from.length - fromExtension.length);
      const toStem = to.slice(0, to.length - toExtension.length);
      for (const path of new Set(allowed)) {
        if (path === from || path.startsWith(`${from}/`)) {
          const addedExtension = toExtension === '' ? fromExtension : '';
          createdPath(`${to}${addedExtension}${path.slice(from.length)}`);
        } else if (path === `${fromStem}.md` || path === `${fromStem}.mdx`) {
          createdPath(`${toStem}${path.slice(fromStem.length)}`);
        }
      }
    },
    createdPage(path: string): void {
      createdPath(storedPagePath(path));
    },
    check() {
      const current = inventory(contentDir);
      const leftovers = [...current].filter((path) => !allowed.has(path)).sort();
      return { leftovers, entries: current.size };
    },
  };
}

export type WorkerContentTracker = ReturnType<typeof trackWorkerContent>;
