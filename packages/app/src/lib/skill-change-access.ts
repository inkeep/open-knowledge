import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { useDocumentAccess } from '@/editor/document-access';

export function useCanChangeSkillsIn(): (scope: SkillScope) => boolean {
  const { canEdit } = useDocumentAccess();
  return (scope) => canEdit || scope !== 'project';
}
