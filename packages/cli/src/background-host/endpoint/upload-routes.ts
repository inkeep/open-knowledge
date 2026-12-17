import { FILE_TRANSFER_UPLOAD_PART } from '@inkeep/openknowledge-core/public-api';
import { matchesTemplate, pathTemplate } from './contract-operations.ts';

const UPLOAD_PART_METHOD = FILE_TRANSFER_UPLOAD_PART.method.toUpperCase();
const UPLOAD_PART_TEMPLATE = pathTemplate(FILE_TRANSFER_UPLOAD_PART.path);

export function isUploadPartRoute(method: string, path: string): boolean {
  return method === UPLOAD_PART_METHOD && matchesTemplate(path.split('/'), UPLOAD_PART_TEMPLATE);
}
