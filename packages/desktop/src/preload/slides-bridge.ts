import type { SlidevPluginReport } from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCommand,
  SlidePreviewCopy,
} from '@inkeep/openknowledge-core/slides-preview';
import type { OkSlidesOpenResult } from '../shared/ipc-channels.ts';
import type { IpcInvoker } from '../shared/ipc-invoke.ts';

export interface SlidesBridge {
  openCloud(documentId: string, copy: SlidePreviewCopy): Promise<OkSlidesOpenResult>;
  preview(command: SlidePreviewCommand): Promise<LocalSlidePreviewResult>;
  pluginStatus(): Promise<SlidevPluginReport>;
  installPlugin(): Promise<SlidevPluginReport>;
}

export function createSlidesBridge(invoke: IpcInvoker): SlidesBridge {
  return {
    preview: async (command) => {
      const result = await invoke('ok:slides:dispatch', { kind: 'preview', command });
      if (result.kind !== 'preview') throw new Error('ok:slides:dispatch: expected preview result');
      return result.result;
    },
    openCloud: async (documentId: string, copy: SlidePreviewCopy) => {
      const result = await invoke('ok:slides:dispatch', { kind: 'cloud-open', documentId, copy });
      if (result.kind !== 'open') throw new Error('ok:slides:dispatch: expected open result');
      return result;
    },
    pluginStatus: async () => {
      const result = await invoke('ok:slides:dispatch', { kind: 'plugin-status' });
      if (result.kind !== 'plugin-status')
        throw new Error('ok:slides:dispatch: expected plugin-status result');
      const { kind: _kind, ...report } = result;
      return report;
    },
    installPlugin: async () => {
      const result = await invoke('ok:slides:dispatch', { kind: 'plugin-install' });
      if (result.kind !== 'plugin-status')
        throw new Error('ok:slides:dispatch: expected plugin-status result');
      const { kind: _kind, ...report } = result;
      return report;
    },
  };
}
