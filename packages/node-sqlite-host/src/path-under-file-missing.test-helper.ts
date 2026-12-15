import type * as Fs from 'node:fs';
import type * as FsPromises from 'node:fs/promises';

const underFile = (
  error: unknown,
  path: unknown,
  lstatSync: typeof Fs.lstatSync,
): error is Error => {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOTDIR') return false;
  if (typeof path !== 'string') return true;
  try {
    lstatSync(path);
    return false;
  } catch {
    return true;
  }
};

const missing = (error: Error) =>
  Object.assign(new Error(error.message.replace('ENOTDIR', 'ENOENT')), { code: 'ENOENT' });

export function pathUnderFileMissingFs(fs: typeof Fs): typeof Fs & { default: typeof Fs } {
  const reportedAsMissing = <Call extends (...args: never[]) => unknown>(call: Call): Call =>
    ((...args: Parameters<Call>) => {
      try {
        return Reflect.apply(call, fs, args);
      } catch (error) {
        if (!underFile(error, args[0], fs.lstatSync)) throw error;
        const options: unknown = args[1];
        if (
          typeof options === 'object' &&
          options !== null &&
          'throwIfNoEntry' in options &&
          options.throwIfNoEntry === false
        )
          return undefined;
        throw missing(error);
      }
    }) as Call;
  const reported = {
    lstatSync: reportedAsMissing(fs.lstatSync),
    statSync: reportedAsMissing(fs.statSync),
    readdirSync: reportedAsMissing(fs.readdirSync),
    readFileSync: reportedAsMissing(fs.readFileSync),
    openSync: reportedAsMissing(fs.openSync),
    realpathSync: Object.assign(reportedAsMissing(fs.realpathSync), {
      native: reportedAsMissing(fs.realpathSync.native),
    }),
  };
  return { ...fs, ...reported, default: { ...fs, ...reported } };
}

export function pathUnderFileMissingFsPromises(
  fsp: typeof FsPromises,
  lstatSync: typeof Fs.lstatSync,
): typeof FsPromises & { default: typeof FsPromises } {
  const reportedAsMissing = <Call extends (...args: never[]) => Promise<unknown>>(
    call: Call,
  ): Call =>
    (async (...args: Parameters<Call>) => {
      try {
        return await Reflect.apply(call, fsp, args);
      } catch (error) {
        if (!underFile(error, args[0], lstatSync)) throw error;
        throw missing(error);
      }
    }) as Call;
  const reported = {
    lstat: reportedAsMissing(fsp.lstat),
    stat: reportedAsMissing(fsp.stat),
    realpath: reportedAsMissing(fsp.realpath),
    readdir: reportedAsMissing(fsp.readdir),
    readFile: reportedAsMissing(fsp.readFile),
    open: reportedAsMissing(fsp.open),
    opendir: reportedAsMissing(fsp.opendir),
    rm: reportedAsMissing(fsp.rm),
    unlink: reportedAsMissing(fsp.unlink),
  };
  return { ...fsp, ...reported, default: { ...fsp, ...reported } };
}
