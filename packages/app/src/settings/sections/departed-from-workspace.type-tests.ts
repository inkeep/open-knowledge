import { departedFromWorkspace } from './departed-from-workspace';

export const afterAddingMembers = departedFromWorkspace(null, 'brains.members.add');

export const afterChangingTheAudience = departedFromWorkspace(null, 'brains.audience.update');

// @ts-expect-error -- only the add-members and audience flows name who left the workspace; role changes and removals can also refuse with members_ineligible but do not use this helper.
export const afterChangingARole = departedFromWorkspace(null, 'brains.members.update');
