import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { desktopGatewayExpectation } from './background-host/gateway/owner-proof.ts';
import type { DesktopProductName } from './constants/product.ts';
import { type DesktopBuild, decodeDesktopBuild } from './desktop-build.ts';

export function readDesktopBuild(resources: string, slot: DesktopProductName): DesktopBuild {
  return readBuild(resources, slot, 'build');
}

export function readOssServeBuild(mainDir: string): DesktopBuild {
  return readBuild(mainDir, 'oss', 'serve');
}

function readBuild(
  resources: string,
  slot: DesktopProductName,
  command: DesktopBuild['command'],
): DesktopBuild {
  const build = decodeDesktopBuild(
    JSON.parse(readFileSync(join(resources, 'desktop-build.json'), 'utf8')),
  );
  if (build.slot !== slot || build.command !== command)
    throw new Error(
      'This desktop-build.json belongs to a different installation. Rebuild the desktop app.',
    );
  return build;
}

export function ossGatewayExpectation(resources: string | null, origin: string | undefined) {
  if (resources === null)
    throw new Error('Run the bundled OpenKnowledge-OSS command from this installation.');
  return desktopGatewayExpectation(readDesktopBuild(resources, 'oss'), origin);
}
