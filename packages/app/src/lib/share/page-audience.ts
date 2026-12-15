import type { BrainCapabilityList, OpenEnum } from '@inkeep/openknowledge-core/public-api';
import { everyoneInWorkspaceEdits } from '@/lib/data/raised-access';
import { type ShareAudience, shareAudienceOf } from './share-people';
import type { DocumentAccess, PendingFileInvitation } from './share-reads';

export interface PageAudienceInputs {
  readonly workspaceKind: 'personal' | 'team' | null;
  readonly workspacesPending: boolean;
  readonly brainAudience: OpenEnum<DocumentAccess['audience']> | undefined;
  readonly brainCapabilities: BrainCapabilityList | undefined;
  readonly access: Pick<DocumentAccess, 'audience' | 'generalAccess' | 'people'> | undefined;
  readonly invitations: readonly PendingFileInvitation[] | undefined;
}

export interface PageAudience {
  readonly audience: ShareAudience | null;
  readonly teamBrain: boolean;
  readonly teamCanEdit: boolean;
  readonly generalAccess: DocumentAccess['generalAccess'] | null;
  readonly generalAccessState: 'personal' | 'loading' | 'visible';
}

export type LinkAudience = 'only-you' | 'people-invited' | 'people-with-access' | 'workspace';

export function pageAudience({
  workspaceKind,
  workspacesPending,
  brainAudience,
  brainCapabilities,
  access,
  invitations,
}: PageAudienceInputs): PageAudience {
  const personal = workspaceKind === 'personal';
  const audience =
    access !== undefined && invitations !== undefined
      ? shareAudienceOf(
          personal ? { ...access, audience: 'restricted', generalAccess: 'restricted' } : access,
          invitations,
        )
      : !personal && access?.generalAccess === 'unrecognized'
        ? null
        : brainAudience === 'team'
          ? personal
            ? 'project'
            : 'workspace'
          : null;
  return {
    audience,
    teamBrain: (access?.audience ?? brainAudience) === 'team',
    teamCanEdit: everyoneInWorkspaceEdits('team', brainCapabilities),
    generalAccess: personal ? 'restricted' : (access?.generalAccess ?? null),
    generalAccessState: personal ? 'personal' : workspacesPending ? 'loading' : 'visible',
  };
}

export function linkAudienceOf(
  page: PageAudience,
  othersHaveAccess: boolean | null,
): LinkAudience | null {
  if (othersHaveAccess === null || page.generalAccessState === 'loading') return null;
  if (page.generalAccessState === 'personal')
    return othersHaveAccess ? 'people-invited' : 'only-you';
  if (page.audience === 'workspace') return 'workspace';
  if (page.generalAccess === 'restricted')
    return othersHaveAccess ? 'people-with-access' : 'only-you';
  return null;
}
