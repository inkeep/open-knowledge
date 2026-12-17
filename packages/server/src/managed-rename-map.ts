import { randomUUID } from 'node:crypto';
import { prependFrontmatter, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { wikiLinkStem } from './doc-extensions.ts';
import {
  type CanonicalPath,
  canonicalPathBeforeRename,
  type FolderLinkDestination,
  type FolderLinkDestinations,
  type RenamedDocDestination,
  rebaseFileReferencesForSourceMove,
  rewriteJsxSrcRefsForDocumentRename,
  rewriteJsxSrcRefsForRenameMap,
  rewriteMarkdownLinksForDocumentRename,
  rewriteMarkdownLinksForRenameMap,
  rewriteOutboundMarkdownLinksForSourceMove,
  rewriteWikiLinksForRenameMap,
  type WikiRenameContext,
} from './managed-rename-rewrite.ts';

interface ManagedRenameRewriteSummary {
  markdown: string;
  rewrites: number;
}
function rewriteSupportedLinksForRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite = rewriteMarkdownLinksForDocumentRename(
    body,
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    canonical,
    { rebaseContainingDocImages: false },
  );
  const jsxRewrite = rewriteJsxSrcRefsForDocumentRename(
    markdownRewrite.markdown,
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    canonical,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsxRewrite.markdown),
    rewrites: markdownRewrite.rewrites + jsxRewrite.rewrites,
  };
}

function rewriteLinksToRenamedDocs(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath,
  markdownLinks: boolean,
  folder?: FolderLinkDestination,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite = markdownLinks
    ? rewriteMarkdownLinksForRenameMap(body, sourceDocumentPath, destination, canonical, folder)
    : { markdown: body, rewrites: 0 };
  const jsxRewrite = rewriteJsxSrcRefsForRenameMap(
    markdownRewrite.markdown,
    sourceDocumentPath,
    destination,
    canonical,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsxRewrite.markdown),
    rewrites: markdownRewrite.rewrites + jsxRewrite.rewrites,
  };
}

export function applyRenameMap(
  content: string,
  currentPath: string,
  wikiContext: WikiRenameContext,
  movedFiles: ReadonlyMap<string, string> = new Map(),
  folders?: FolderLinkDestinations,
  movedTo?: string,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(content);
  const wikiRewrite = rewriteWikiLinksForRenameMap(body, currentPath, wikiContext);
  const canonical = canonicalPathBeforeRename(wikiContext);
  let markdown = prependFrontmatter(frontmatter, wikiRewrite.markdown);
  let rewrites = wikiRewrite.rewrites;

  const renamedTo = wikiContext.renames.get(currentPath) ?? movedTo;
  const selfRenamedTo =
    renamedTo !== undefined && renamedTo !== currentPath ? renamedTo : undefined;

  if (selfRenamedTo !== undefined) {
    const selfPass = rewriteSupportedLinksForRename(
      markdown,
      currentPath,
      currentPath,
      selfRenamedTo,
      canonical,
    );
    markdown = selfPass.markdown;
    rewrites += selfPass.rewrites;

    const targets = {
      pages: wikiContext.renames,
      files: movedFiles,
      ...(folders === undefined ? {} : { folder: folders.holding }),
      canonical,
    };
    const { frontmatter: fm2, body: body2 } = stripFrontmatter(markdown);
    const outboundPass = rewriteOutboundMarkdownLinksForSourceMove(
      body2,
      currentPath,
      selfRenamedTo,
      targets,
    );
    const filePass = rebaseFileReferencesForSourceMove(
      outboundPass.markdown,
      currentPath,
      selfRenamedTo,
      targets,
    );
    markdown = prependFrontmatter(fm2, filePass.markdown);
    rewrites += outboundPass.rewrites + filePass.rewrites;
  }

  const resolutionSourceName = selfRenamedTo ?? currentPath;
  const markdownLinks = selfRenamedTo === undefined;

  const placeholders = new Map<string, string>();
  const placeholderToFinal = new Map<string, string>();
  const toPlaceholder: RenamedDocDestination = (documentPath) => {
    if (documentPath === currentPath) return undefined;
    const to = wikiContext.renames.get(documentPath);
    if (to === undefined || to === documentPath) return undefined;
    let placeholder = placeholders.get(documentPath);
    if (placeholder === undefined) {
      const token = `__OK_RENAME_${randomUUID().replaceAll('-', '')}__`;
      placeholder = `${token}${to.slice(wikiLinkStem(to).length)}`;
      placeholders.set(documentPath, placeholder);
      placeholderToFinal.set(placeholder, to);
      placeholderToFinal.set(token, to);
    }
    return placeholder;
  };

  const phase1 = rewriteLinksToRenamedDocs(
    markdown,
    resolutionSourceName,
    toPlaceholder,
    canonical,
    markdownLinks,
    folders?.named,
  );
  if (phase1.rewrites > 0) {
    rewrites += phase1.rewrites;
    markdown = rewriteLinksToRenamedDocs(
      phase1.markdown,
      resolutionSourceName,
      (documentPath) => placeholderToFinal.get(documentPath),
      canonical,
      markdownLinks,
    ).markdown;
  }

  return { markdown, rewrites };
}
