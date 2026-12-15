import type * as NativeConfig from '@inkeep/openknowledge-native-config';
import { describeNativeFailure, requireNativeConfigModule } from './load-native-config.ts';

type NativeConfigModule = typeof NativeConfig;

function loadNativeConfigOrThrow(): NativeConfigModule {
  let failure: unknown;
  const loaded = requireNativeConfigModule({}, (context, err) => {
    failure = new Error(describeNativeFailure(context, err));
  });
  if (loaded === null) {
    throw new Error(
      'The native-config addon is not available beside this build (dist/native/index.js) and is not installed as a package.',
      failure === undefined ? undefined : { cause: failure },
    );
  }
  return loaded as NativeConfigModule;
}

const nativeConfig = loadNativeConfigOrThrow();

export const FileLock = nativeConfig.FileLock;
export const adoptSystemCrashReporter = nativeConfig.adoptSystemCrashReporter;
export const createNewFile = nativeConfig.createNewFile;
export const exchangeFiles = nativeConfig.exchangeFiles;
export const exchangeSupported = nativeConfig.exchangeSupported;
export const fileIdentityAtPath = nativeConfig.fileIdentityAtPath;
export const folderVolumeUuid = nativeConfig.folderVolumeUuid;
export const listKeyringAccounts = nativeConfig.listKeyringAccounts;
export const parseTomlToJson = nativeConfig.parseTomlToJson;
export const publishFile = nativeConfig.publishFile;
export const readProcessStart = nativeConfig.readProcessStart;
export const removeMcpServer = nativeConfig.removeMcpServer;
export const removeMcpServerKey = nativeConfig.removeMcpServerKey;
export const renameMcpServer = nativeConfig.renameMcpServer;
export const replaceExistingFile = nativeConfig.replaceExistingFile;
export const resolveSymlinkWritePath = nativeConfig.resolveSymlinkWritePath;
export const syncFileAndParents = nativeConfig.syncFileAndParents;
export const upsertMcpServer = nativeConfig.upsertMcpServer;
export const verifyPlacedCopy = nativeConfig.verifyPlacedCopy;
export type { McpEditResult, SymlinkWritePaths } from '@inkeep/openknowledge-native-config';
