import { describe, expect, test } from 'vitest';
import {
  invitationPath,
  LAUNCHER_INBOX_VIEW,
  LAUNCHER_VIEW_PARAM,
  notificationInboxPath,
  workspacePathById,
  workspaceSettingsPathById,
} from './account-links.ts';

describe('account page links', () => {
  test('the inbox is the launcher at the site root showing its inbox view', () => {
    expect(notificationInboxPath()).toBe('/?view=inbox');
    expect(new URLSearchParams(notificationInboxPath().slice(1)).get(LAUNCHER_VIEW_PARAM)).toBe(
      LAUNCHER_INBOX_VIEW,
    );
  });

  test("a workspace's permanent address by id sits under Cloud's own pages", () => {
    expect(workspacePathById('ws_acme')).toBe('/~/workspaces/ws_acme');
  });

  test('a workspace id that would break the path is percent-encoded', () => {
    expect(workspacePathById('a/b?c#d')).toBe('/~/workspaces/a%2Fb%3Fc%23d');
  });

  test("a settings section's permanent address by id sits under the workspace's", () => {
    expect(workspaceSettingsPathById('a/b?c#d', 'members')).toBe(
      '/~/workspaces/a%2Fb%3Fc%23d/settings/members',
    );
  });

  test("an invitation's link is its page under the Cloud origin, the id percent-encoded", () => {
    expect(invitationPath('a/b?c#d')).toBe('/invitations/a%2Fb%3Fc%23d');
  });
});
