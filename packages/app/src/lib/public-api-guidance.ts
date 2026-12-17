import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { isDesktopPage } from '@/lib/brain-capabilities';

export function clientOutdatedGuidance(): string {
  if (
    typeof window !== 'undefined' &&
    window.okDesktop?.config?.updateEligibility === 'self-managed'
  )
    return t`Rebuild from newer source and reopen the app`;
  return isDesktopPage()
    ? t`Update OpenKnowledge to keep working with this brain.`
    : t`Reload the page to keep working with this brain.`;
}

export function unreadableAnswerGuidance(): string {
  if (
    typeof window !== 'undefined' &&
    window.okDesktop?.config?.updateEligibility === 'self-managed'
  )
    return t`Rebuild from newer source and reopen the app`;
  return isDesktopPage()
    ? t`This version of OpenKnowledge cannot read the server's answer. Update the OpenKnowledge desktop app, then try again.`
    : t`This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.`;
}

export function unknownGeneralAccessGuidance(): MessageDescriptor {
  if (
    typeof window !== 'undefined' &&
    window.okDesktop?.config?.updateEligibility === 'self-managed'
  )
    return msg`Rebuild from newer source and reopen the app`;
  return isDesktopPage()
    ? msg`This version of OpenKnowledge doesn't recognize this setting. Update the app to see it, or choose a setting to replace it.`
    : msg`This version of OpenKnowledge doesn't recognize this setting. Reload the page to get the latest version, or choose a setting to replace it.`;
}

export function unknownTeamGeneralAccessGuidance(): MessageDescriptor {
  if (
    typeof window !== 'undefined' &&
    window.okDesktop?.config?.updateEligibility === 'self-managed'
  )
    return msg`Rebuild from newer source and reopen the app`;
  return isDesktopPage()
    ? msg`This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Update the app to see it.`
    : msg`This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Reload the page to get the latest version.`;
}

export function gatewayFailureGuidance(): string {
  return t`Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.`;
}

export function unconfirmedFileChangeGuidance(): string {
  return t`Could not confirm the change. Check Files before trying again.`;
}

export function unconfirmedSkillChangeGuidance(): string {
  return t`Could not confirm the change. Check Skills before trying again.`;
}
