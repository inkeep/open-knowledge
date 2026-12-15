import { fileTypeFromBuffer } from 'file-type';
import { cloudAssetClassForWith } from './asset-type.ts';

export function cloudAssetClassFor(name: string, bytesFromStart: Uint8Array): Promise<string> {
  return cloudAssetClassForWith({ fileTypeFromBuffer }, name, bytesFromStart);
}
