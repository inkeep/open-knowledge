export function tokenSubject(token: string | undefined): string | undefined {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const sub: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).sub;
    return typeof sub === 'string' && sub.length > 0 ? sub : undefined;
  } catch {
    return undefined;
  }
}

export function catalogAccount(
  pointer: { readonly issuer: string; readonly resource: string },
  principal: string | undefined,
): string {
  return `${pointer.issuer}|${pointer.resource}|${principal ?? ''}`;
}
