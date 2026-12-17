import {
  externalSkillFileLivePath,
  isExternalSkillPath,
} from '@inkeep/openknowledge-core/constants/cc1';
import { docNavigationTarget, hashFromDocNavigationTarget } from '@/components/navigation-targets';
import { useDocumentContext } from '@/editor/DocumentContext';
import { replaceHashWithoutNavigation } from '@/lib/doc-hash';
import { brainSkillFilePath } from '@/lib/managed-artifact-doc-name';
import { type EditExternalSkillResult, editExternalSkill } from '@/lib/skills-api';

function skillFilePath(name: string, skillPath: string, rel: string): string {
  if (isExternalSkillPath(skillPath)) return externalSkillFileLivePath(name, rel);
  return brainSkillFilePath(skillPath, rel);
}

export function useOpenSkillForEdit(): (
  name: string,
  home: string,
  opts?: { replaceActive?: boolean; rel?: string },
) => Promise<EditExternalSkillResult> {
  const { openTarget } = useDocumentContext();
  return async (name, home, opts) => {
    const res = await editExternalSkill({ name, home });
    if (!res.ok) return res;
    const documentPath = opts?.rel
      ? skillFilePath(name, res.documentPath, opts.rel)
      : res.documentPath;
    const disposition = opts?.replaceActive ? 'preview' : 'permanent';
    const target = docNavigationTarget(documentPath, 'studio');
    openTarget(
      target,
      opts?.replaceActive ? { tabBehavior: 'replace-active', disposition } : { disposition },
    );
    replaceHashWithoutNavigation(hashFromDocNavigationTarget(target), disposition);
    return { ok: true, documentPath };
  };
}
