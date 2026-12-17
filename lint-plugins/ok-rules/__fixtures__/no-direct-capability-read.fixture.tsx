import { can, readBrainCapabilities, whyNot } from '@inkeep/openknowledge-core/public-api';

declare const reply: { capabilities: Parameters<typeof readBrainCapabilities>[0] };
const aliasedCaps = reply.capabilities;
const read = readBrainCapabilities(reply.capabilities);
const { capabilities: permissions } = reply;

export const direct = reply.capabilities.edit.allowed;
export const indexed = reply.capabilities['edit'].allowed;
export const aliased = permissions.edit.reasons;
export const truthy = aliasedCaps.createDocuments ? 'yes' : 'no';
export const readTruthy = read.edit && 'yes';
export const optional = reply?.capabilities?.edit;
const { edit } = reply.capabilities;

export { edit };
export const permitted = can(read, 'createDocuments');
export const reasons = whyNot(read, 'edit');
export const forwarded = reply.capabilities;
export const unrelated = { edit: true }.edit;

declare const bundle: { capabilities: { hooks: boolean; canEdit: boolean } };
export const hooks = bundle.capabilities.hooks;
export const internal = bundle.capabilities.canEdit;

export function computedAllowed(
  capabilities: Parameters<typeof readBrainCapabilities>[0],
  action: 'edit' | 'comment',
) {
  return capabilities[action].allowed;
}

export function computedTruthy(
  caps: Parameters<typeof readBrainCapabilities>[0],
  action: 'edit' | 'comment',
) {
  return caps[action] ? 'allowed' : 'refused';
}

export function hostFeature(
  hostCapabilities: { desktopWindow: boolean; syncsWithGit: boolean },
  feature: 'desktopWindow' | 'syncsWithGit',
) {
  return hostCapabilities[feature];
}

declare const workspace: {
  capabilities: Parameters<
    typeof import('@inkeep/openknowledge-core/public-api').readWorkspaceLeaveCapabilities
  >[0];
};
declare function readWorkspaceLeaveCapabilities(
  capabilities: typeof workspace.capabilities,
): typeof workspace.capabilities;
const leaveRead = readWorkspaceLeaveCapabilities(workspace.capabilities);

export const leaveDirect = workspace.capabilities.leave.allowed;
export const leaveTruthy = leaveRead.leave ? 'yes' : 'no';
export const leavePermitted = can(leaveRead, 'leave');
