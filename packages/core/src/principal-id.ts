export const CONTROL_PLANE_PRINCIPAL_ID_SOURCE = 'usr_[a-z0-9]{12}';
export const CONTROL_PLANE_PRINCIPAL_ID_PATTERN = new RegExp(
  `^${CONTROL_PLANE_PRINCIPAL_ID_SOURCE}$`,
);
const localPrincipalIdPattern =
  // oxlint-disable-next-line ok/no-raw-uuid-validator -- a local principal ID is local- plus a UUID by format, outside the Cloud resource registry
  /^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isControlPlanePrincipalId(value: string): boolean {
  return CONTROL_PLANE_PRINCIPAL_ID_PATTERN.test(value);
}

export function isLocalPrincipalId(value: string): boolean {
  return localPrincipalIdPattern.test(value);
}

export function isPrincipalId(value: string): boolean {
  return isControlPlanePrincipalId(value) || isLocalPrincipalId(value);
}

export function isPrincipalWriterId(value: string): boolean {
  return isPrincipalId(value) || /^principal-[^/]+$/.test(value);
}

export function carryLocalPrincipalId(stored: string): string | null {
  const carried = stored.startsWith('principal-')
    ? `local-${stored.slice('principal-'.length).toLowerCase()}`
    : stored;
  return isLocalPrincipalId(carried) ? carried : null;
}

export function mintLocalPrincipalId(): string {
  return `local-${globalThis.crypto.randomUUID()}`;
}
