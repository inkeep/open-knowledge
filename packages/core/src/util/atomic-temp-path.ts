import { randomUUID } from 'node:crypto';
import { ATOMIC_TEMP_INFIX } from './atomic-temp-name.ts';

export {
  ASSET_PUBLISH_TEMP_STEM,
  ATOMIC_TEMP_GLOB,
  ATOMIC_TEMP_INFIX,
  ATOMIC_TEMP_PATH_RE,
  isAssetPublishTemp,
} from './atomic-temp-name.ts';

export function atomicTempPath(absPath: string): string {
  return `${absPath}${ATOMIC_TEMP_INFIX}${randomUUID()}`;
}
