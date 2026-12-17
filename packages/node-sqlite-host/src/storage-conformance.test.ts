import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type CapabilityProfile,
  type ConformanceBox,
  createConformanceContext,
  FOLDER_HOST_CAPABILITY_PROFILE,
  profileOf,
  registerConformanceSuite,
  runExpectationProgrammatic,
  sameBytesInADirectoryAreFoundAsADuplicate,
} from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asCli } from './connection-type.test-helper.ts';
import { startLocalFolderHost } from './local-folder.ts';

const BOOT_TIMEOUT_MS = 30_000;

async function startFolderHostBox(): Promise<ConformanceBox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-conformance-folder-host-')));
  const removeRoot = () => rm(root, { recursive: true, force: true });
  try {
    await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    const folder = join(root, 'notes');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
    const host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
    const { assetStore, runtime } = host;
    const { storage } = host.localBrain;
    return {
      transport: {
        baseUrl: host.url,
        projectApiUrl: `${host.url}/v1/brains/local`,
        request: (url, init) => fetch(url, asCli(init)),
      },
      profile: profileOf(
        {
          historyStore: storage.historyStore,
          collaborationPersistence: storage.collaborationPersistence,
          assetStore,
        },
        { servesStoredAssetPaths: true, advancesContentGeneration: true },
      ),
      probes: {
        assetStore,
        isDocLoaded: async (documentPath) => runtime.hocuspocus.documents.has(documentPath),
        readStoredHeads: () => runtime.application.documentCorpusReadService.readStoredHeads(),
        readStoredHead: (path) =>
          storage.collaborationPersistence.readStoredHead(storedDocumentPath(path)),
        contentGeneration: async () => storage.changeSignal.getContentGeneration(),
      },
      async stop() {
        try {
          await host.close();
        } finally {
          await removeRoot();
        }
      },
    };
  } catch (error) {
    await removeRoot();
    throw error;
  }
}

registerConformanceSuite({
  backendLabel: 'store-backed folder host',
  expectedProfile: FOLDER_HOST_CAPABILITY_PROFILE,
  makeBox: startFolderHostBox,
});

describe('conformance self-test — a non-conforming declaration reddens the suite', () => {
  const DISHONEST_PROFILE = {
    ...FOLDER_HOST_CAPABILITY_PROFILE,
    hasAssetDedup: false,
  } as const satisfies CapabilityProfile;
  let box: ConformanceBox;

  beforeAll(async () => {
    box = await startFolderHostBox();
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await box?.stop();
  }, BOOT_TIMEOUT_MS);

  it('fails an expectation when the declared capability disagrees with the behavior', async () => {
    const ctx = createConformanceContext(box.transport, DISHONEST_PROFILE, box.probes);
    const result = await runExpectationProgrammatic(
      sameBytesInADirectoryAreFoundAsADuplicate,
      ctx,
      DISHONEST_PROFILE,
    );
    expect(result.engaged).toBe(false);
    expect(
      result.failure,
      'the suite must redden when declaration and behavior disagree',
    ).toBeDefined();
  });

  it('passes the same expectation when the declaration is honest (control)', async () => {
    const ctx = createConformanceContext(box.transport, box.profile, box.probes);
    const result = await runExpectationProgrammatic(
      sameBytesInADirectoryAreFoundAsADuplicate,
      ctx,
      box.profile,
    );
    expect(result.engaged).toBe(true);
    expect(result.failure).toBeUndefined();
  });
});
