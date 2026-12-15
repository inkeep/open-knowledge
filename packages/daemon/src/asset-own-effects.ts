import type { AssetLaneFs } from './asset-lane.ts';
import type { Trash } from './trash.ts';

export interface OwnAssetEffects {
  landing(target: string, source: string): void;
  reservation(absPath: string): (() => void) | undefined;
  removal(absPath: string): void;
  directory(absDir: string): void;
}

export function noteOwnAssetWrites(fs: AssetLaneFs, own: OwnAssetEffects): AssetLaneFs {
  return Object.assign(Object.create(fs) as AssetLaneFs, {
    rename: (from: string, to: string) => {
      own.landing(to, from);
      own.removal(from);
      return fs.rename(from, to);
    },
    link: (existingPath: string, newPath: string) => {
      own.landing(newPath, existingPath);
      return fs.link(existingPath, newPath);
    },
    unlink: (path: string) => {
      own.removal(path);
      return fs.unlink(path);
    },
  });
}

export function noteOwnAssetTrash(trash: Trash, own: OwnAssetEffects): Pick<Trash, 'recover'> {
  return {
    recover: (relPath, absPath, assertAdmitted) => {
      own.removal(absPath);
      return trash.recover(relPath, absPath, assertAdmitted);
    },
  };
}
