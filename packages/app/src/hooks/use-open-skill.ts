import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { createElement, Fragment } from 'react';
import { renderEntityName } from '@/components/entity-name';
import {
  docNavigationTarget,
  hashFromDocNavigationTarget,
  type SkillFileView,
  skillFileNavigationTarget,
} from '@/components/navigation-targets';
import { useDocumentContext } from '@/editor/DocumentContext';
import type { TabOpenDisposition } from '@/editor/editor-panes';
import { useSkills, whenSkillsListContains } from '@/hooks/use-skills';
import {
  hashFromSkillFile,
  pushHashWithoutNavigation,
  replaceHashWithoutNavigation,
} from '@/lib/doc-hash';
import { beginSkillWrite, endSkillWrite } from '@/lib/documents-events';
import { skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import { openSkillPreviewTab } from '@/lib/open-managed-artifact-tab';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { listSkills } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

export function useOpenSkill(): (
  scope: SkillScope,
  name: string,
  opts?: {
    replaceActive?: boolean;
    path?: string;
    replaceHistory?: boolean;
    host?: string;
    initialView?: SkillFileView;
  },
) => void {
  const { openTarget } = useDocumentContext();
  const skillsState = useSkills();
  return (scope, name, opts) => {
    const skillName = renderEntityName(name);
    const open = (docName: string) => {
      const listed =
        skillsState.status === 'ready' &&
        skillsState.data.some((sk) => sk.scope === scope && sk.name === name);
      if (!listed) {
        beginSkillWrite(scope, name);
        void whenSkillsListContains(scope, name).then(() => endSkillWrite(scope, name));
      }
      const disposition: TabOpenDisposition = opts?.replaceActive ? 'preview' : 'permanent';
      const target = docNavigationTarget(docName, 'studio');
      openTarget(target, { disposition });
      const hash = hashFromDocNavigationTarget(target);
      if (hash === null) return;
      if (opts?.replaceHistory) replaceHashWithoutNavigation(hash, disposition);
      else pushHashWithoutNavigation(hash, disposition);
    };
    const openGlobalFile = () => {
      const target = {
        scope,
        name,
        path: SKILL_MD_PATH,
        ...(opts?.host ? { host: opts.host } : {}),
        ...(opts?.initialView === undefined ? {} : { initialView: opts.initialView }),
      };
      const disposition: TabOpenDisposition = opts?.replaceActive ? 'preview' : 'permanent';
      openTarget(skillFileNavigationTarget(target), { disposition });
      const hash = hashFromSkillFile(target);
      if (opts?.replaceHistory) replaceHashWithoutNavigation(hash, disposition);
      else pushHashWithoutNavigation(hash, disposition);
    };
    const listed = skillsState.status === 'ready' ? skillsState.data : [];
    const sameSkill = (sk: SkillsListEntry) => sk.scope === scope && sk.name === name;
    const entry =
      listed.find((sk) => sameSkill(sk) && opts?.path !== undefined && sk.path === opts.path) ??
      listed.find(
        (sk) =>
          sameSkill(sk) &&
          (opts?.host === undefined
            ? sk.hostQualifier === undefined
            : sk.hostQualifier === opts.host),
      );
    const bundleDirOf = (absolutePath: string): string => {
      const cut = Math.max(absolutePath.lastIndexOf('/'), absolutePath.lastIndexOf('\\'));
      return cut > 0 ? absolutePath.slice(0, cut) : absolutePath;
    };
    if (entry?.managed === true) {
      openSkillPreviewTab({
        flavor: 'builtin',
        source: bundleDirOf(entry.absolutePath ?? entry.path),
        name: entry.name,
        subtitle: '',
        level: entry.scope,
      });
      return;
    }
    if (
      entry &&
      entry.scope === 'project' &&
      entry.canonicalPath !== undefined &&
      entry.absolutePath !== undefined
    ) {
      openSkillPreviewTab({
        flavor: 'linked',
        source: bundleDirOf(entry.absolutePath),
        name: entry.name,
        subtitle: '',
        level: entry.scope,
      });
      return;
    }
    if (scope === 'global') return openGlobalFile();
    if (entry) return open(skillEntryLiveDocName(entry));
    if (scope === 'project' && opts?.path) return open(opts.path.replace(/\.mdx?$/i, ''));
    void (async () => {
      try {
        const res = await listSkills('project');
        if (!res.ok) {
          toast.show({
            title: renderLocalizedMessage(msg({ message: "Couldn't open {name}: {0}" }), {
              name: skillName,
              0: createElement(Fragment, null, res.error),
            }),
            tone: 'error',
          });
          return;
        }
        const fresh = res.skills.find((sk) => sk.scope === scope && sk.name === name);
        if (!fresh) {
          toast.show({
            title: renderLocalizedMessage(
              msg({ message: "Couldn't open {name} — it isn't in the brain's skills yet." }),
              { name: skillName },
            ),
            tone: 'error',
          });
          return;
        }
        open(skillEntryLiveDocName(fresh));
      } catch (err) {
        toast.show({
          title: renderLocalizedMessage(msg({ message: "Couldn't open {name}: {0}" }), {
            name: skillName,
            0: createElement(Fragment, null, err instanceof Error ? err.message : String(err)),
          }),
          tone: 'error',
        });
      }
    })();
  };
}
