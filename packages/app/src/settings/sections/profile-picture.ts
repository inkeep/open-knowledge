import {
  CLOUD_ACCOUNT_IMAGE_SOURCES,
  type CloudAccountImageSource,
} from '@inkeep/openknowledge-core/cloud-constants';

export function profilePictureChoice(source: unknown): CloudAccountImageSource | null {
  return CLOUD_ACCOUNT_IMAGE_SOURCES.find((known) => known === source) ?? null;
}
