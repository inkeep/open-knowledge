import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface OpenApiModule {
  readonly snapshot: string;
  readonly module: string;
  readonly exportName: string;
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const OPENAPI_MODULES: readonly OpenApiModule[] = [
  {
    snapshot: 'openapi/public-api.v1.json',
    module: 'src/public-api-openapi.generated.ts',
    exportName: 'publicApiOpenApiDocument',
  },
  {
    snapshot: 'openapi/local-api.v1.json',
    module: 'src/local-api-openapi.generated.ts',
    exportName: 'localApiOpenApiDocument',
  },
];

export function generateOpenApiModules(packageRoot: string = PACKAGE_ROOT): string[] {
  const written: string[] = [];
  for (const { snapshot, module, exportName } of OPENAPI_MODULES) {
    const serialized = JSON.stringify(JSON.parse(readFileSync(join(packageRoot, snapshot), 'utf8')))
      .replaceAll('\\', '\\\\')
      .replaceAll("'", "\\'");
    const source = `export const ${exportName}: unknown = JSON.parse(\n  '${serialized}',\n);\n`;
    const target = join(packageRoot, module);
    if (existsSync(target) && readFileSync(target, 'utf8') === source) continue;
    const scratch = `${target}.${process.pid}.tmp`;
    writeFileSync(scratch, source);
    renameSync(scratch, target);
    written.push(module);
  }
  return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  for (const module of generateOpenApiModules()) {
    process.stderr.write(`@inkeep/openknowledge-core: generated ${module}\n`);
  }
}
