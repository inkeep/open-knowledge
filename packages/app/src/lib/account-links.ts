import { type AccountLinks, AccountLinksSchema } from '@inkeep/openknowledge-core/config-api';
import {
  type WorkspaceSettingsSection,
  workspaceSettingsPathById,
} from '@inkeep/openknowledge-core/notifications-api';
import { getCloudBrain } from './brain-capabilities';

export type { AccountLinks };

export function parseAccountLinks(value: unknown): AccountLinks | null {
  const parsed = AccountLinksSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

interface CloudWindow {
  readonly okDesktop?: object;
  readonly location: { readonly origin: string };
}

export function cloudOrigin(windowLike: CloudWindow = window): string {
  return getCloudBrain({ okDesktop: windowLike.okDesktop })?.origin ?? windowLike.location.origin;
}

export function workspaceSettingsUrl(
  links: AccountLinks,
  section: WorkspaceSettingsSection,
  windowLike?: CloudWindow,
): string {
  return new URL(workspaceSettingsPathById(links.workspaceId, section), cloudOrigin(windowLike))
    .href;
}
