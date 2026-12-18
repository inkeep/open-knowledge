export function doubleQuotedYamlScalar(value: string): string {
  return JSON.stringify(value);
}

export function singleQuotedYamlScalar(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
