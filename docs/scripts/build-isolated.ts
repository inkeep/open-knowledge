import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolatedBuild } from '../../packages/core/scripts/isolated-build.ts';

import { internalCommand } from '../src/lib/isolated-build.ts';
import { prepareIsolatedContent } from './isolated-content.ts';

if (process.argv.includes('--help')) {
  process.stdout.write(`OK_ISOLATED_BUILD=1 OK_CLOUD_ORIGIN=https://api.example.test OK_SITE_ORIGIN=https://site.example.test pnpm --dir docs run build:isolated
From public/openknowledge after frozen install. Use the same two nonproduction HTTPS origins as the desktop build (HTTP only on loopback). Output: docs/.next. No deployment or release.\n`);
  process.exit(0);
}

const { cloudOrigin, siteOrigin, id } = isolatedBuild(process.env);
const profile = { cloud: cloudOrigin, site: siteOrigin, id };

function run(...args: string[]) {
  const pnpm = process.env.npm_execpath;
  if (!pnpm) throw new Error('Use pnpm run build:isolated');
  const script = /\.[cm]?js$/.test(pnpm);
  execFileSync(script ? process.execPath : pnpm, script ? [pnpm, ...args] : args, {
    stdio: 'inherit',
    env: { ...process.env, OK_DOCS_BUILD_PROFILE: JSON.stringify(profile) },
  });
}

run('--dir', '../packages/core', 'run', 'build');
run('run', 'generate:code-pages');
await prepareIsolatedContent(process.cwd(), profile);
run('exec', 'node', '--import', 'tsx', 'scripts/validate-link.ts');
run('exec', 'next', 'build');

const app = '.next/server/app';
const forbidden =
  /https?:\/\/(?:(?:app|www|docs)\.)?openknowledge\.(?:com|ai)(?![\w.-])|github\.com\/inkeep\/openknowledge\/releases|@inkeep\/openknowledge|\/download\/(?:stable|beta|cloud)\b/;
const output = (file: string) => readFileSync(join(app, file), 'utf8');
for (const file of readdirSync(app, { recursive: true, encoding: 'utf8' })) {
  if (!file.endsWith('.html') && !file.endsWith('.body')) continue;
  if (file.startsWith('og/') || file.startsWith('opengraph-image')) continue;
  if (forbidden.test(output(file))) throw new Error(`Public destination in ${file}`);
}
for (const [file, expected] of [
  ['robots.txt.body', 'Disallow: /'],
  ['docs/errors.html', `${cloudOrigin}/v1/docs`],
  ['docs/get-started/sign-up.html', 'noindex'],
  ['docs/integrations/openclaw.html', 'restart the OpenClaw gateway'],
  ['docs/reference/mcp.html', 'id="where-openknowledge-mcp-runs-a-tool-call"'],
  ['llms.txt.body', `${siteOrigin}/docs/`],
  ['llms-full.txt.body', `${cloudOrigin}/mcp`],
  ['llms.mdx/ai-tools/cli.body', `${internalCommand(id)} login --server ${cloudOrigin}`],
] as const) {
  if (!output(file).includes(expected)) throw new Error(`Missing isolated output in ${file}`);
}
