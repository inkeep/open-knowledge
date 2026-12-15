export function cloudTestToken(subject: string, revision = 'fixture'): string {
  const claims = Buffer.from(JSON.stringify({ sub: subject })).toString('base64url');
  return `fixture.${claims}.${revision}`;
}
