import { useDocumentContext } from '@/editor/DocumentContext';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import { useSettingValue } from '@/settings/root/use-setting';
import { useAgentFollow } from './use-agent-follow';

export function AgentFollowHost() {
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const { systemProvider, activeDocName, openDocument, readOnlyDocument } = useDocumentContext();
  useAgentFollow({
    enabled: readOnlyDocument === undefined,
    systemProvider,
    activeDocName,
    openDocument: (docName) =>
      openDocument(docName, { disposition: previewOpenDisposition(previewTabsEnabled) }),
  });
  return null;
}
