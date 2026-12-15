import { randomUUID } from 'node:crypto';
import { prependFrontmatter, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { wikiLinkStem } from './doc-extensions.ts';
import {
  type CanonicalDocName,
  canonicalDocNameBeforeRename,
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
  sourceDocName: string,
  oldDocName: string,
  newDocName: string,
  canonical: CanonicalDocName,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite = rewriteMarkdownLinksForDocumentRename(
    body,
    sourceDocName,
    oldDocName,
    newDocName,
    canonical,
    { rebaseContainingDocImages: false },
  );
  const jsxRewrite = rewriteJsxSrcRefsForDocumentRename(
    markdownRewrite.markdown,
    sourceDocName,
    oldDocName,
    newDocName,
    canonical,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsxRewrite.markdown),
    rewrites: markdownRewrite.rewrites + jsxRewrite.rewrites,
  };
}

function rewriteLinksToRenamedDocs(
  markdown: string,
  sourceDocName: string,
  destination: RenamedDocDestination,
  canonical: CanonicalDocName,
  markdownLinks: boolean,
  folder?: FolderLinkDestination,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite = markdownLinks
    ? rewriteMarkdownLinksForRenameMap(body, sourceDocName, destination, canonical, folder)
    : { markdown: body, rewrites: 0 };
  const jsxRewrite = rewriteJsxSrcRefsForRenameMap(
    markdownRewrite.markdown,
    sourceDocName,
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
  currentDocName: string,
  wikiContext: WikiRenameContext,
  movedFiles: ReadonlyMap<string, string> = new Map(),
  folders?: FolderLinkDestinations,
  movedTo?: string,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(content);
  const wikiRewrite = rewriteWikiLinksForRenameMap(body, currentDocName, wikiContext);
  const canonical = canonicalDocNameBeforeRename(wikiContext);
  let markdown = prependFrontmatter(frontmatter, wikiRewrite.markdown);
  let rewrites = wikiRewrite.rewrites;

  const renamedTo = wikiContext.renames.get(currentDocName) ?? movedTo;
  const selfRenamedTo =
    renamedTo !== undefined && renamedTo !== currentDocName ? renamedTo : undefined;

  if (selfRenamedTo !== undefined) {
    const selfPass = rewriteSupportedLinksForRename(
      markdown,
      currentDocName,
      currentDocName,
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
      currentDocName,
      selfRenamedTo,
      targets,
    );
    const filePass = rebaseFileReferencesForSourceMove(
      outboundPass.markdown,
      currentDocName,
      selfRenamedTo,
      targets,
    );
    markdown = prependFrontmatter(fm2, filePass.markdown);
    rewrites += outboundPass.rewrites + filePass.rewrites;
  }

  const resolutionSourceName = selfRenamedTo ?? currentDocName;
  const markdownLinks = selfRenamedTo === undefined;

  const placeholders = new Map<string, string>();
  const placeholderToFinal = new Map<string, string>();
  const toPlaceholder: RenamedDocDestination = (docName) => {
    if (docName === currentDocName) return undefined;
    const to = wikiContext.renames.get(docName);
    if (to === undefined || to === docName) return undefined;
    let placeholder = placeholders.get(docName);
    if (placeholder === undefined) {
      const token = `__OK_RENAME_${randomUUID().replaceAll('-', '')}__`;
      placeholder = `${token}${to.slice(wikiLinkStem(to).length)}`;
      placeholders.set(docName, placeholder);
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
      (docName) => placeholderToFinal.get(docName),
      canonical,
      markdownLinks,
    ).markdown;
  }

  return { markdown, rewrites };
}
