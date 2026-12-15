import type * as fs from 'node:fs';

export const statx = { refused: false };

export const unreadable = new Set<string>();

export function statsAsLibuvAfterStatxRefusal(original: typeof fs) {
  const asLibuvReportsWithoutStatx = <Stat>(path: unknown, read: () => Stat): Stat => {
    if (typeof path === 'string' && unreadable.has(path))
      throw Object.assign(new Error(`EACCES: permission denied, stat '${path}'`), {
        code: 'EACCES',
      });
    const stat = read();
    if (statx.refused && stat instanceof Object && 'ctimeNs' in stat && 'ctimeMs' in stat)
      Object.assign(stat, { birthtimeNs: stat.ctimeNs, birthtimeMs: stat.ctimeMs });
    return stat;
  };
  const statSync = ((...args: Parameters<typeof original.statSync>) =>
    asLibuvReportsWithoutStatx(args[0], () =>
      Reflect.apply(original.statSync, original, args),
    )) as typeof original.statSync;
  const lstatSync = ((...args: Parameters<typeof original.lstatSync>) =>
    asLibuvReportsWithoutStatx(args[0], () =>
      Reflect.apply(original.lstatSync, original, args),
    )) as typeof original.lstatSync;
  return { ...original, default: { ...original, statSync, lstatSync }, statSync, lstatSync };
}
