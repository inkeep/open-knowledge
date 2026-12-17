import { docNavigationTarget, hashFromDocNavigationTarget } from '@/components/navigation-targets';
import { hashFromSkillPreview, isSameHash, type SkillPreviewHashTarget } from '@/lib/doc-hash';
import { currentRoute, pushRoute } from './app-route';

export function openManagedArtifactTab(documentPath: string): void {
  if (typeof window === 'undefined') return;
  const hash = hashFromDocNavigationTarget(docNavigationTarget(documentPath, 'studio'));
  if (!isSameHash(currentRoute(), hash)) pushRoute(hash);
}

export function openSkillPreviewTab(target: SkillPreviewHashTarget): void {
  if (typeof window === 'undefined') return;
  const hash = hashFromSkillPreview(target);
  if (currentRoute() !== hash) pushRoute(hash);
}
