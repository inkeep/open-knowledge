import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { decodeHrefPath, encodeHrefPath } from '@inkeep/openknowledge-core';
import { fixLinkTargets } from './link-targets.ts';
import { pathKey } from './paths.ts';
import type { Report } from './plan.ts';
import { pageHeading } from './rows.ts';

const NOTION_URL =
  /^https?:\/\/(?:www\.)?(?:notion\.so|app\.notion\.com|(?:[\w-]+\.)?notion\.site)\//i;
const PAGE_ID = /(?:^|[-/])([\da-f]{32})\/?$/i;

export function exportLinks(
  paths: ReadonlyMap<string, string>,
  redirects: ReadonlyMap<string, string>,
  pages: ReadonlyMap<string, string>,
  report: Report,
  databases: ReadonlyMap<string, ReadonlySet<string>>,
  { root, fragmentTargets }: { root: string; fragmentTargets: Set<string> },
) {
  const byCase = Map.groupBy(paths.keys(), pathKey);
  const byId = Map.groupBy(pages.keys(), (path) =>
    basename(path)
      .match(/(?:^| )([a-f0-9]{32})\.mdx?$/i)?.[1]
      .toLowerCase(),
  );
  return (source: string, content: string) => {
    const from = paths.get(source) ?? source;
    return fixLinkTargets(content, {
      resolve(href, line) {
        function unresolved(reason: Report['unresolvedLinks'][number]['reason']) {
          report.unresolvedLinks.push({ path: from, line, href, reason });
          return { href };
        }
        const base = href.split(/[?#]/, 1)[0];
        const fragment = href.indexOf('#');
        const hasFragment = fragment >= 0 && fragment + 1 < href.length;
        const rooted = base.startsWith('/') && !base.startsWith('//');
        const local = rooted ? base.slice(1) : base;
        let suffix = href.slice(base.length);
        let target: string;
        let rewrite = false;
        if (NOTION_URL.test(href)) {
          const id = base.match(PAGE_ID)?.[1].toLowerCase();
          const matches = id && byId.get(id);
          if (!matches) return unresolved('notion-missing');
          if (matches.length !== 1) return unresolved('notion-ambiguous');
          target = matches[0];
          suffix = fragment >= 0 ? href.slice(fragment) : '';
          report.notionLinksFixed++;
          rewrite = true;
        } else {
          if (!base && hasFragment) fragmentTargets.add(source);
          if (!local || /^[a-z][\w+.-]*:/i.test(base) || isAbsolute(local) || base.includes('\\'))
            return { href };
          const wanted = resolve(rooted ? root : dirname(source), decodeHrefPath(local));
          let matches = byCase.get(pathKey(wanted));
          if (!matches && !extname(wanted)) {
            matches = ['.md', '.mdx'].flatMap((ext) => byCase.get(pathKey(wanted + ext)) ?? []);
            rewrite = true;
          }
          if (!matches?.length) return unresolved('missing');
          if (paths.has(wanted)) target = wanted;
          else {
            if (matches.length !== 1) return unresolved('ambiguous');
            target = matches[0];
            if (!rewrite || wanted !== target.slice(0, -extname(target).length)) report.caseFixed++;
            rewrite = true;
          }
          const redirect = redirects.get(target);
          if (redirect) {
            target = redirect;
            rewrite = true;
          }
        }
        const to = paths.get(target);
        if (!to) return unresolved('missing');
        if (hasFragment) fragmentTargets.add(target);
        const parentheses = /[()]/.test(base);
        if (parentheses) report.parenthesesEncoded++;
        const directory = rooted ? root : dirname(from);
        const path =
          rewrite || from !== source || to !== target || parentheses
            ? encodeHrefPath(relative(directory, to).split(sep).join('/'))
            : local;
        if (resolve(directory, decodeHrefPath(path)) !== to)
          throw new Error('Link target changed during migration');
        return {
          href: (rooted ? '/' : '') + path + suffix,
          title: pageHeading(pages.get(target) ?? ''),
          database: databases.get(target),
        };
      },
    });
  };
}
