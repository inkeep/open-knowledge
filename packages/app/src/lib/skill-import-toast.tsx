import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { EntityName } from '@/components/entity-name';
import { toast } from '@/lib/toast';

export type SkillImportKind = 'import' | 'upload';

interface SkillImportResult {
  name: string;
  alreadyImported?: boolean;
  warnings?: string[];
}

export function announceSkillImport(kind: SkillImportKind, result: SkillImportResult): void {
  const skillName = <EntityName>{result.name}</EntityName>;
  let title: ReactNode;
  if (result.alreadyImported) {
    title =
      kind === 'upload' ? (
        <Trans>{skillName} was already added (identical content).</Trans>
      ) : (
        <Trans>{skillName} was already imported (identical content).</Trans>
      );
  } else {
    title =
      kind === 'upload' ? (
        <Trans>Uploaded {skillName}.</Trans>
      ) : (
        <Trans>Imported {skillName}.</Trans>
      );
  }
  toast.show({ title, tone: 'success' });
  for (const warning of result.warnings ?? []) {
    toast.show({ title: warning, tone: 'warning' });
  }
}
