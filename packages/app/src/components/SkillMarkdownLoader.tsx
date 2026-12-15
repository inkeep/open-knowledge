import { skillFileLiveDocName, skillLiveDocName } from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { SkillMarkdownViewer } from '@/components/SkillMarkdownViewer';
import { ViewerErrorPane, ViewerLoadingPane } from '@/components/ViewerStatusPane';
import type { loadSkillFileText } from '@/lib/skills-api';
import { useViewerText } from './use-viewer-text';

const DATA_ATTR = 'data-skill-markdown';

export function SkillMarkdownLoader({
  scope,
  name,
  path,
  fileName,
  loadText,
}: {
  scope: SkillScope;
  name: string;
  path: string;
  fileName: string;
  loadText: (signal: AbortSignal) => ReturnType<typeof loadSkillFileText>;
}) {
  const fetchState = useViewerText({ loadText });

  if (fetchState.status === 'loading') {
    return <ViewerLoadingPane fileName={fileName} dataAttr={DATA_ATTR} />;
  }
  if (fetchState.status === 'error') {
    return (
      <ViewerErrorPane fileName={fileName} dataAttr={DATA_ATTR} message={fetchState.message} />
    );
  }
  return (
    <SkillMarkdownViewer
      fileName={fileName}
      text={fetchState.content}
      linkBaseDocName={skillFileLiveDocName(scope, name, path)}
      skillPathLinkDocName={skillLiveDocName(scope, name)}
    />
  );
}
