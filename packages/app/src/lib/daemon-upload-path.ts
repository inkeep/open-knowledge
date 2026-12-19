import {
  CLOUD_ASSET_WRITE_REFUSALS,
  type CloudAssetWriteRefusal,
  type CloudAssetWriteResult,
  type CloudAssetWriteTarget,
  type OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { planUpload } from '@inkeep/openknowledge-core/uploads';
import { brainCapabilities, getCloudBrain } from '@/lib/brain-capabilities';
import { getShownBrain } from '@/lib/brain-scope';
import { listedAssetsForWrite } from '@/lib/listed-assets';
import { refreshLocalRender } from '@/lib/local-render';
import { advertisedOrCompiledUploadLimits } from '@/lib/upload-limits-store';
import { heldSettingEntry } from '@/settings/root/setting-reader';

type NameRefusal = Extract<CloudAssetWriteResult, { readonly reason: 'name-refused' }>;

export type DaemonWriteRefusal =
  | {
      readonly reason:
        | Exclude<CloudAssetWriteRefusal, 'name-refused' | 'not-bound' | 'too-large'>
        | 'failed';
    }
  | { readonly reason: 'too-large'; readonly maxSize: number }
  | {
      readonly reason: 'name-refused';
      readonly nameReason: NameRefusal['nameReason'];
      readonly clashesWith?: string;
    };

export type DaemonWrite =
  | { readonly kind: 'not-active' }
  | {
      readonly kind: 'written';
      readonly projectUrl: string;
      readonly path: string;
      readonly deduped: boolean;
      readonly page: boolean;
    }
  | { readonly kind: 'refused'; readonly refusal: DaemonWriteRefusal };

const NOT_ACTIVE: DaemonWrite = { kind: 'not-active' };

type WriteAsset = OkDesktopBridge['cloud']['writeAsset'];

interface DesktopCloudWriter {
  readonly projectUrl: string;
  readonly attachmentFolder: CloudAssetWriteTarget['attachmentFolder'];
  readonly writeAsset: WriteAsset;
}

function desktopCloudWriter(): DesktopCloudWriter | null {
  const brain = getCloudBrain();
  const writeAsset = window.okDesktop?.cloud?.writeAsset;
  if (!brainCapabilities().cloudFolderMirror || brain === null || writeAsset === undefined) {
    return null;
  }
  return {
    projectUrl: brain.projectUrl,
    attachmentFolder: heldSettingEntry('content.attachmentFolderPath', getShownBrain())?.value,
    writeAsset,
  };
}

export type DaemonWriteTarget = Omit<
  CloudAssetWriteTarget,
  'projectUrl' | 'linkedAssetPaths' | 'listedAssets' | 'uploadLimits' | 'attachmentFolder'
>;

interface DaemonWriteOptions {
  readonly linkedAssetPaths?: () => readonly string[];
}

export async function writeThroughDaemon(
  file: File,
  target: DaemonWriteTarget,
  options: DaemonWriteOptions = {},
): Promise<DaemonWrite> {
  const writer = desktopCloudWriter();
  if (writer === null) return NOT_ACTIVE;
  const { projectUrl: brainUrl, attachmentFolder, writeAsset } = writer;
  const limits = advertisedOrCompiledUploadLimits();
  const plan = planUpload(file.size, limits);
  if (!plan.ok) {
    return {
      kind: 'refused',
      refusal:
        plan.reason === 'too-large'
          ? { reason: 'too-large', maxSize: limits.maxSize }
          : { reason: 'invalid-request' },
    };
  }
  let result: CloudAssetWriteResult;
  try {
    const linkedAssetPaths = options.linkedAssetPaths?.();
    const listedAssets = listedAssetsForWrite();
    result = await writeAsset(file, {
      ...target,
      projectUrl: brainUrl,
      uploadLimits: limits,
      ...(attachmentFolder === undefined ? {} : { attachmentFolder }),
      ...(linkedAssetPaths === undefined ? {} : { linkedAssetPaths }),
      ...(listedAssets.length === 0 ? {} : { listedAssets }),
    });
  } catch (error) {
    console.error('[daemon-upload] the Desktop write call failed', error);
    return { kind: 'refused', refusal: { reason: 'failed' } };
  }
  if (result.ok) {
    refreshLocalRender();
    return {
      kind: 'written',
      projectUrl: brainUrl,
      path: result.path,
      deduped: result.deduped,
      page: result.page === true,
    };
  }
  if (result.reason === 'name-refused') {
    return {
      kind: 'refused',
      refusal:
        result.nameReason === 'case-clash'
          ? { reason: 'name-refused', nameReason: 'case-clash', clashesWith: result.clashesWith }
          : { reason: 'name-refused', nameReason: result.nameReason },
    };
  }
  if (result.reason === 'not-bound') return NOT_ACTIVE;
  if (result.reason === 'too-large') {
    return { kind: 'refused', refusal: { reason: 'too-large', maxSize: result.maxSize } };
  }
  if (!isKnownWriteRefusal(result.reason)) {
    console.error('[daemon-upload] the Desktop answered with an unknown refusal', result.reason);
    return { kind: 'refused', refusal: { reason: 'failed' } };
  }
  return { kind: 'refused', refusal: { reason: result.reason } };
}

function isKnownWriteRefusal(reason: string): reason is CloudAssetWriteRefusal {
  return (CLOUD_ASSET_WRITE_REFUSALS as readonly string[]).includes(reason);
}
