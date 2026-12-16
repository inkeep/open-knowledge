import type { UserConfig } from 'tsdown';
import { defineConfig } from 'tsdown';

const externalizePinoInDts: NonNullable<UserConfig['plugins']> = [
  {
    name: 'externalize-pino-in-dts',
    resolveId(id, importer) {
      if ((id === 'pino' || id.startsWith('pino/')) && importer && /\.d\.[cm]?ts$/.test(importer)) {
        return { id, external: true };
      }
      return null;
    },
  },
];

export default defineConfig({
  // `parse-worker` must stay its own entry: parse-pool.ts spawns it as a
  // worker_threads file next to the importing bundle (`./parse-worker.mjs`
  // sibling probe), so inlining it into index.mjs would leave no file to
  // spawn in dist-based installs.
  // `merge` is the pure merge-core subpath for out-of-process consumers (the
  // folder daemon); bundling it separately keeps the server runtime out of
  // their module graph.
  // `telemetry` is the second out-of-process subpath (same rationale as
  // `merge`): the daemon instruments itself with these helpers and must not
  // load the server runtime to do it.
  entry: {
    'global-skill-import': 'src/global-skill-import.ts',
    'legacy-skill-migration': 'src/legacy-skill-migration.ts',
    'external-skill-documents': 'src/external-skill-documents.ts',
    'polled-path-watcher': 'src/polled-path-watcher.ts',
    'local-skill-host': 'src/local-skill-host.ts',
    'machine-skill-catalog': 'src/machine-skill-catalog.ts',
    'skill-provenance': 'src/skill-provenance-api.ts',
    'brain-reads': 'src/brain-reads/index.ts',
    'brain-reads-rpc': 'src/brain-reads/rpc.ts',
    'remote-shell': 'src/bash/remote-shell/index.ts',
    'brain-forwarding': 'src/brain-forwarding.ts',
    'cli-support': 'src/cli-support.ts',
    'server-discovery': 'src/server-discovery.ts',
    'brain-spawn-diagnostics': 'src/brain-spawn-diagnostics.ts',
    'brain-tool-definitions': 'src/mcp/brain/definitions.ts',
    'brain-mcp-request-body': 'src/mcp/brain/shared/request-body.ts',
    'brain-cloud-api-tools': 'src/mcp/brain/generated/definitions.ts',
    'brain-mcp-catalog': 'src/mcp/brain/catalog.ts',
    'brain-mcp-device-settings': 'src/mcp/brain/device-settings.ts',
    index: 'src/index.ts',
    'parse-worker': 'src/parse-worker.ts',
    merge: 'src/merge.ts',
    telemetry: 'src/telemetry.ts',
    'sync-handshake-span-extension': 'src/sync-handshake-span-extension.ts',
    'fs-traced': 'src/fs-traced.ts',
    'stat-signature': 'src/stat-signature.ts',
    'operation-tracing': 'src/operation-tracing.ts',
    'storage-core': 'src/storage-core.ts',
    'storage-runtime': 'src/storage-runtime.ts',
    'text-only-write': 'src/text-only-write.ts',
    kernel: 'src/kernel.ts',
    'brain-runtime': 'src/brain-runtime.ts',
    'skill-placements': 'src/skill-placements-api.ts',
    'retired-home-move': 'src/retired-home-move.ts',
    'watcher-decisions': 'src/watcher-decisions.ts',
    'brain-public-api': 'src/brain-public-api.ts',
    'brain-bootstrap': 'src/public-api/bootstrap.ts',
    'public-api-boundary': 'src/public-api/boundary.ts',
    'public-api-handler': 'src/public-api/handler.ts',
    'device-skills-api': 'src/device-skills-api.ts',
    'local-endpoint-answer': 'src/public-api/local-endpoint-answer.ts',
    'public-api-brain-ownership': 'src/public-api/brain-ownership.ts',
    'public-api-skill-registry': 'src/public-api/skill-registry-reader.ts',
    'asset-serving': 'src/asset-serving.ts',
    'doc-extensions': 'src/doc-extensions.ts',
    'runtime-logger': 'src/runtime-logger.ts',
    'trust-system-ca': 'src/trust-system-ca.ts',
    'version-constants': 'src/version-constants.ts',
    problem: 'src/http/problem.ts',
    'brain-action-authority': 'src/brain-action-authority.ts',
    'entry-actions': 'src/entry-actions.ts',
    'public-brain-actions': 'src/public-brain-actions.ts',
    'brain-mcp': 'src/mcp/brain/handler.ts',
    'brain-mcp-transport-error': 'src/mcp/brain/shared/transport-error.ts',
    'api-contract': 'src/api-contract.ts',
    'api-openapi': 'src/api-openapi.ts',
    'config-file-watcher': 'src/config-file-watcher.ts',
    'comments-api': 'src/comments-api.ts',
    'api-docs-layout': 'src/api-docs-layout.ts',
    'skill-registry-api': 'src/skill-registry-api.ts',
  },
  unbundle: false,
  format: 'esm',
  dts: { tsconfig: 'tsconfig.build.json' },
  clean: true,
  plugins: externalizePinoInDts,
  deps: {
    neverBundle: ['@parcel/watcher'],
    // The packaged Electron app installs the server into node_modules and
    // resolves bare specifiers through it. If any future native dep makes
    // electron-builder relocate this package into app.asar.unpacked/ (the
    // same mechanism that bit packages/cli), bare `import 'pino'`
    // would fail because Node's resolver from app.asar.unpacked/ walks the
    // real filesystem only and can't cross into the sibling app.asar/ for
    // node_modules. Inlining the logger deps makes the server's dist
    // self-contained regardless of where electron-builder places it. Scope
    // is intentionally narrow: OTel + Hocuspocus + Tiptap + Yjs stay
    // externalized because their bundling behavior is non-trivial and they
    // are not implicated in the cli bug pattern.
    alwaysBundle: [/^pino(\/|$)/, /^pino-pretty(\/|$)/],
  },
});
