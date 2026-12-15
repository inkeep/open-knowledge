function withoutXmlComments(plist: string): string {
  return plist.replace(/<!--[\s\S]*?-->/g, '');
}

export function activeAssociatedDomains(plist: string): string[] {
  const domains =
    /<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
      withoutXmlComments(plist),
    )?.[1] ?? '';
  return Array.from(domains.matchAll(/<string>([^<]*)<\/string>/g), (match) => match[1] ?? '');
}

export function activeApplicationIdentifier(plist: string): string | undefined {
  return /<key>com\.apple\.application-identifier<\/key>\s*<string>([^<]*)<\/string>/.exec(
    withoutXmlComments(plist),
  )?.[1];
}
