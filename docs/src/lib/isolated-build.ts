export interface IsolatedBuild {
  site: string;
  cloud: string;
  id: string;
}

export function isolatedBuild(): IsolatedBuild | undefined {
  const profile = process.env.OK_DOCS_BUILD_PROFILE;
  if (!profile) return;
  const { cloud, site, id } = JSON.parse(profile);
  if (!site || !cloud || !/^[a-f0-9]{16}$/.test(id)) throw new Error('Use pnpm run build:isolated');
  return { site, cloud, id };
}

export function internalCommand(id: string) {
  return `openknowledge-internal-${id}`;
}
