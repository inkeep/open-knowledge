import {
  externalSkillFileLiveDocName,
  isExternalSkillDocName,
} from '@inkeep/openknowledge-core/constants/cc1';
import { docNavigationTarget, hashFromDocNavigationTarget } from '@/components/navigation-targets';
import { useDocumentContext } from '@/editor/DocumentContext';
import { replaceHashWithoutNavigation } from '@/lib/doc-hash';
import { brainSkillFileDocName } from '@/lib/managed-artifact-doc-name';
import { type EditExternalSkillResult, editExternalSkill } from '@/lib/skills-api';

function skillFileDocName(name: string, skillDocName: string, rel: string): string {
  if (isExternalSkillDocName(skillDocName)) return externalSkillFileLiveDocName(name, rel);
  return brainSkillFileDocName(skillDocName, rel);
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
    const docName = opts?.rel ? skillFileDocName(name, res.docName, opts.rel) : res.docName;
    const disposition = opts?.replaceActive ? 'preview' : 'permanent';
    const target = docNavigationTarget(docName, 'studio');
    openTarget(
      target,
      opts?.replaceActive ? { tabBehavior: 'replace-active', disposition } : { disposition },
    );
    const hash = hashFromDocNavigationTarget(target);
    if (hash !== null) replaceHashWithoutNavigation(hash, disposition);
    return { ok: true, docName };
  };
}
