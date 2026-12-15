import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { startLocalFolderHost as startRealHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';

function barrierPaths(contentDir: string) {
  const dir = join(contentDir, '.openknowledge', 'local', 'shutdown-read-barrier');
  return { dir, target: join(dir, 'target'), reached: join(dir, 'reached') };
}

export function prepareShutdownReadBarrier(contentDir: string, relativePath: string) {
  const paths = barrierPaths(contentDir);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.target, relativePath);
  return { moduleUrl: import.meta.url, reached: () => existsSync(paths.reached) };
}

function installReadBarrier(contentDir: string): () => void {
  const paths = barrierPaths(contentDir);
  if (existsSync(paths.reached)) return () => {};
  const targetPath = join(contentDir, readFileSync(paths.target, 'utf8'));
  const release = Promise.withResolvers<void>();
  const readFile = fs.readFile;
  const open = fs.open;
  fs.readFile = new Proxy(readFile, {
    apply(target, receiver, args) {
      if (args[0] !== targetPath) return Reflect.apply(target, receiver, args);
      writeFileSync(paths.reached, 'readFile');
      return release.promise.then(() => Reflect.apply(target, receiver, args));
    },
  });
  fs.open = new Proxy(open, {
    apply(target, receiver, args) {
      if (args[0] !== targetPath) return Reflect.apply(target, receiver, args);
      writeFileSync(paths.reached, 'open');
      return release.promise.then(() => Reflect.apply(target, receiver, args));
    },
  });
  syncBuiltinESMExports();
  return () => {
    fs.readFile = readFile;
    fs.open = open;
    syncBuiltinESMExports();
    release.resolve();
  };
}

export async function startLocalFolderHost(options: Parameters<typeof startRealHost>[0]) {
  const release = installReadBarrier(options.contentDir);
  try {
    const host = await startRealHost(options);
    return {
      ...host,
      close() {
        try {
          return host.close();
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
