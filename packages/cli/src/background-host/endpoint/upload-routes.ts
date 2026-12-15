import {
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
} from '@inkeep/openknowledge-core/public-api';
import { matchesTemplate, pathTemplate } from './contract-operations.ts';

export type UploadRoute = 'usage' | 'part';

const UPLOAD_ROUTES = [
  {
    route: 'usage',
    method: FILE_TRANSFER_UPLOAD_USAGE.method.toUpperCase(),
    template: pathTemplate(FILE_TRANSFER_UPLOAD_USAGE.path),
  },
  {
    route: 'part',
    method: FILE_TRANSFER_UPLOAD_PART.method.toUpperCase(),
    template: pathTemplate(FILE_TRANSFER_UPLOAD_PART.path),
  },
] as const;

export function uploadRouteOf(method: string, path: string): UploadRoute | undefined {
  const segments = path.split('/');
  return UPLOAD_ROUTES.find(
    (upload) => upload.method === method && matchesTemplate(segments, upload.template),
  )?.route;
}
