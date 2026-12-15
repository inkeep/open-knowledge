import {
  CLOUD_SEARCH_OPEN_EVENT,
  type CloudSearchOpenDetail,
} from '@inkeep/openknowledge-core/cloud-request-headers';

export function announceSearchOpen(surface: CloudSearchOpenDetail['surface']): void {
  window.dispatchEvent(
    new CustomEvent<CloudSearchOpenDetail>(CLOUD_SEARCH_OPEN_EVENT, { detail: { surface } }),
  );
}
