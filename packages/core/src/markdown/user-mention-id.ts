import { isControlPlanePrincipalId } from '../principal-id.ts';

export function isUserMentionId(value: string): boolean {
  return isControlPlanePrincipalId(value);
}
