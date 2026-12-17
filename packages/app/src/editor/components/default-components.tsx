import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
} from '@inkeep/openknowledge-core/constants/upload';
import type { DefaultComponentOverride } from '@inkeep/openknowledge-core/custom-components';
import type { ReactNode } from 'react';
import { Accordion as AccordionView } from './Accordion.tsx';
import { AlignBlock } from './AlignBlock.tsx';
import { Audio } from './Audio.tsx';
import { Callout as CalloutView } from './Callout.tsx';
import { Embed as EmbedView } from './Embed.tsx';
import { ExcalidrawEmbed } from './ExcalidrawEmbed.tsx';
import { File as FileView } from './File.tsx';
import { Image } from './Image.tsx';
import { MathView } from './Math.tsx';
import { MermaidView } from './Mermaid.tsx';
import { Mirror as MirrorView } from './Mirror.tsx';
import { MirrorSource as MirrorSourceView } from './MirrorSource.tsx';
import { Pdf as PdfView } from './Pdf.tsx';
import { Tab as TabView } from './Tab.tsx';
import { Tabs as TabsView } from './Tabs.tsx';
import { Video } from './Video.tsx';

type Renderer<Props> = (props: Props) => ReactNode;

type Alignment = 'center' | 'left' | 'right';

interface CalloutProps {
  /** The kind of callout. It sets the icon and the accent color. */
  type?:
    | 'note'
    | 'tip'
    | 'important'
    | 'warning'
    | 'caution'
    | 'abstract'
    | 'info'
    | 'todo'
    | 'success'
    | 'question'
    | 'failure'
    | 'danger'
    | 'bug'
    | 'example'
    | 'quote';
  /** A heading above the body. */
  title?: string;
  /** A Lucide icon in place of the icon of the type, as `lucide:Lightbulb`. */
  icon?: string;
  /** An accent color in place of the color of the type, as a hex value such as `#F05032`. */
  color?: string;
  /**
   * Lets readers fold the callout. In the blockquote form, `> [!TYPE]+` starts open and
   * `> [!TYPE]-` starts closed.
   */
  collapsible?: boolean;
  /** Starts a foldable callout open. */
  defaultOpen?: boolean;
  /** The body of the callout. */
  children: ReactNode;
}

interface ImgProps {
  /** The path or URL of the image. */
  src: string;
  /** Text that describes the image. Screen readers use it, and it stands in for a failed image. */
  alt: string;
  /** The display width in pixels. */
  width?: number;
  /** The display height in pixels. */
  height?: number;
  /** Image candidates for different screens, as `x.png 1x, y.png 2x`. */
  srcset?: string;
  /** The display size hint that goes with `srcset`. */
  sizes?: string;
  /** When the browser loads the image. `lazy` waits until the image is near the screen. */
  loading?: 'eager' | 'lazy';
  /** The tooltip of the image. */
  title?: string;
  /** How the browser decodes the image. */
  decoding?: 'sync' | 'async' | 'auto';
  /** The priority of the image download. */
  fetchpriority?: 'high' | 'low' | 'auto';
  /** The CORS mode of the image request. */
  crossorigin?: 'anonymous' | 'use-credentials';
  /** The referrer policy of the image request, as an HTML `referrerpolicy` value. */
  referrerpolicy?: string;
  /** The position of the block in the column. */
  align?: Alignment;
}

interface VideoProps {
  /** The path or URL of the video, or a YouTube, Vimeo or Loom link. */
  src: string;
  /** Shows the player controls. */
  controls?: boolean;
  /** Starts playback as soon as the video loads. Browsers usually allow this only with `muted`. */
  autoplay?: boolean;
  /**
   * An image that shows before playback. A relative path starts from the page folder, and a path
   * that starts with / starts from the brain root.
   */
  poster?: string;
  /** The player width in pixels. */
  width?: number;
  /** The player height in pixels. */
  height?: number;
  /** The tooltip of the video. */
  title?: string;
  /** Starts with the sound off. */
  muted?: boolean;
  /** Starts again from the beginning at the end of playback. */
  loop?: boolean;
  /** Plays in the page on iOS, not in full screen. */
  playsinline?: boolean;
  /** How much of the video the browser loads before playback. */
  preload?: 'none' | 'metadata' | 'auto';
  /** The position of the block in the column. */
  align?: Alignment;
}

interface AudioProps {
  /** The path or URL of the audio file. */
  src: string;
  /** Shows the player controls. */
  controls?: boolean;
  /** Starts playback as soon as the audio loads. Browsers usually allow this only with `muted`. */
  autoplay?: boolean;
  /** The tooltip of the player. */
  title?: string;
  /** Starts with the sound off. */
  muted?: boolean;
  /** Starts again from the beginning at the end of playback. */
  loop?: boolean;
  /** How much of the audio the browser loads before playback. */
  preload?: 'none' | 'metadata' | 'auto';
}

interface PdfProps {
  /** The path or URL of the PDF. */
  src: string;
  /** A label for the PDF viewer, for screen readers. */
  title?: string;
  /** Viewer settings as one URL fragment with no leading #, such as `page=3&height=600`. */
  anchor?: string;
}

interface ExcalidrawProps {
  /** The path of the `.excalidraw` board, relative to the page or to the brain root. */
  src: string;
  /** A label for the board, for screen readers. */
  title?: string;
}

interface FileProps {
  /** The path or URL of the file to download. */
  src: string;
}

interface EmbedProps {
  /** The URL of the page to show. It must start with http:// or https://. */
  src: string;
  /** A label for the frame, for screen readers. */
  title?: string;
  /** The frame width as a CSS length, such as `100%` or `640px`. */
  width?: string;
  /** The frame height as a CSS length, such as `26rem` or `480px`. */
  height?: string;
  /** The position of the block in the column. */
  align?: Alignment;
}

interface AccordionProps {
  /** The heading that readers click to open or close the section. */
  title: string;
  /** Starts the section open. */
  defaultOpen?: boolean;
  /** A Lucide icon next to the title, as `lucide:Rocket`. */
  icon?: string;
  /** A subtitle under the title. */
  description?: string;
  /** An HTML id for links to the section, such as `#advanced-options`. */
  id?: string;
  /** A group name. When readers open a section, the other sections with the same name close. */
  name?: string;
  children?: ReactNode;
}

interface TabsProps {
  /** An HTML id for links to the tab group, such as `#install-tabs`. */
  id?: string;
  children?: ReactNode;
}

interface TabProps {
  /** The text on the tab. */
  label: string;
  /** An HTML id for links to the tab, such as `#tab-npm`. */
  id?: string;
  children?: ReactNode;
}

interface MathProps {
  /** The LaTeX source of the equation. KaTeX renders it. */
  formula: string;
  /** An HTML id for links to the equation, such as `#eq-pythagoras`. */
  id?: string;
  /** The language of the formula. LaTeX is the default and the only language that renders. */
  language?: string;
}

interface MermaidProps {
  /** The Mermaid source of the diagram. */
  chart: string;
}

interface MirrorProps {
  /** The page that holds the MirrorSource block, as a path with no extension, such as `api-spec`. */
  src: string;
  /** The name of the MirrorSource block in that page. */
  name: string;
}

interface MirrorSourceProps {
  /** The name that Mirror blocks use to point to this block. */
  name: string;
  /** The content that Mirror blocks copy. */
  children: ReactNode;
}

interface AlignBlockProps {
  /** How the blocks inside line up: left, center, right or justified. */
  align?: Alignment | 'justify';
  /** The tag of the wrapper in the source, `div` or `center`. */
  tag?: string;
  /** The other attributes of the opening tag in the source, kept as written. */
  sourceAttrs?: string;
  children?: ReactNode;
}

const Callout: Renderer<CalloutProps> = CalloutView;
const img: Renderer<ImgProps> = Image;
const video: Renderer<VideoProps> = Video;
const audio: Renderer<AudioProps> = Audio;
const Pdf: Renderer<PdfProps> = PdfView;
const Excalidraw: Renderer<ExcalidrawProps> = ExcalidrawEmbed;
const File: Renderer<FileProps> = FileView;
const Embed: Renderer<EmbedProps> = EmbedView;
const Accordion: Renderer<AccordionProps> = AccordionView;
const Tabs: Renderer<TabsProps> = TabsView;
const Tab: Renderer<TabProps> = TabView;
const MathBlock: Renderer<MathProps> = MathView;
const MermaidFence: Renderer<MermaidProps> = MermaidView;
const Mirror: Renderer<MirrorProps> = MirrorView;
const MirrorSource: Renderer<MirrorSourceProps> = MirrorSourceView;
const HtmlAlignBlock: Renderer<AlignBlockProps> = AlignBlock;

export const defaultComponents = {
  /**
   * A note, tip or warning that stands out. In Markdown it is a GitHub alert, such as `> [!NOTE]`.
   *
   * The type is `note`, `tip`, `important`, `warning`, `caution`, `abstract`, `info`, `todo`,
   * `success`, `question`, `failure`, `danger`, `bug`, `example` or `quote`, as in `> [!WARNING]`.
   * Text after the marker is the title. A `+` or `-` right after the marker makes the callout
   * foldable, open or closed at first: `> [!NOTE]+` or `> [!NOTE]-`.
   *
   * The icon and the color need the JSX form:
   * `<Callout type="tip" icon="lucide:Rocket" color="#F05032">`. The icon is a Lucide name, and
   * the color is a hex value.
   *
   * @example
   * ```md
   * > [!TIP]
   * > Save your work before you deploy.
   * ```
   */
  Callout,
  /**
   * An image that readers can click to zoom.
   *
   * Save the image file in the brain. Give the image alt text that says what it shows.
   *
   * When the Markdown image `![Architecture diagram](./images/diagram.png)` or the wiki embed
   * `![[diagram.png]]` is alone in its paragraph, it shows the same image, with fewer props than
   * the tag.
   *
   * @example
   * ```mdx
   * <img src="./images/diagram.png" alt="Architecture diagram" />
   * ```
   */
  img,
  /**
   * A video player with native controls. It is the component for YouTube, Vimeo and Loom links,
   * not Embed.
   *
   * When the wiki embed `![[demo.mp4]]` is alone in its paragraph, it shows the same player, with
   * fewer props than the tag.
   *
   * @example
   * ```mdx
   * <video src="./media/demo.mp4" />
   * ```
   */
  video,
  /**
   * An audio player with native controls.
   *
   * When the wiki embed `![[interview.mp3]]` is alone in its paragraph, it shows the same player,
   * with fewer props than the tag.
   *
   * @example
   * ```mdx
   * <audio src="./media/interview.mp3" />
   * ```
   */
  audio,
  /**
   * A PDF viewer with thumbnails, page navigation and zoom.
   *
   * The anchor holds viewer settings. `page=3` opens the viewer at page 3, and `height=600` sets
   * its height in pixels. Settings join with `&`, as in `anchor="page=3&height=600"`.
   *
   * @example
   * ```mdx
   * <Pdf src="./files/report.pdf" anchor="page=2" />
   * ```
   */
  Pdf,
  /**
   * A live snapshot of an Excalidraw board in the brain. The board must already exist.
   *
   * The src is a path relative to the page or to the brain root, with the .excalidraw extension.
   * The snapshot follows the board as it changes and links to the canvas editor of the board.
   *
   * @example
   * ```mdx
   * <Excalidraw src="./boards/flow.excalidraw" />
   * ```
   */
  Excalidraw,
  /**
   * A downloadable file, shown as one row with its name, size and a download link.
   *
   * When the wiki embed `![[data.zip]]` is alone in its paragraph, it shows the same row, with
   * fewer props than the tag.
   *
   * @example
   * ```mdx
   * <File src="./files/data.zip" />
   * ```
   */
  File,
  /**
   * A web page in a resizable frame, such as a demo or a Figma file. YouTube, Vimeo and Loom links
   * go in video instead.
   *
   * @example
   * ```mdx
   * <Embed src="https://openknowledge.ai/marketing-assets/ok-logo.png" title="OpenKnowledge logo from the marketing site" />
   * ```
   */
  Embed,
  /**
   * A section that readers can expand. It has a title, and an optional icon and description.
   *
   * The Markdown fallback is a plain `<details>` element, which GitHub also renders. Its title is
   * a `<summary>` on the line right after `<details>`, with no blank line between them. The
   * fallback has no icon or description. `<details open>` starts expanded, and
   * `<details name="faq">` groups sections as `name` does.
   *
   * @example
   * ```mdx
   * <Accordion title="Show me the details" icon="lucide:BookOpen" description="Click to expand">
   *
   * Hidden body content.
   *
   * </Accordion>
   * ```
   */
  Accordion,
  /**
   * Tabs that switch between panels. Each panel is a `<Tab label="...">` child.
   *
   * @example
   * ```mdx
   * <Tabs>
   * <Tab label="macOS">
   *
   * Steps for macOS.
   *
   * </Tab>
   * <Tab label="Windows">
   *
   * Steps for Windows.
   *
   * </Tab>
   * </Tabs>
   * ```
   */
  Tabs,
  /**
   * One panel inside Tabs. Its label is the text on its tab, and it works only inside a `<Tabs>`
   * parent.
   *
   * @example
   * ```mdx
   * <Tab label="macOS">
   *
   * Steps for macOS.
   *
   * </Tab>
   * ```
   */
  Tab,
  /**
   * A block equation in LaTeX, rendered with KaTeX. In Markdown it sits between `$$` lines, or
   * between single `$` signs in a sentence.
   *
   * A `$` in ordinary prose starts math too, so `Cost $5$ each` turns into math. `` `$5` `` or
   * `\$5` keeps a literal dollar sign.
   *
   * An ID or a language needs the JSX form, as `<Math formula="E = mc^2" id="eq-energy" />`.
   *
   * @example
   * ```md
   * $$
   * c = \pm\sqrt{a^2 + b^2}
   * $$
   * ```
   */
  Math: MathBlock,
  /**
   * A Mermaid diagram: flowchart, sequence, class, state, ER, gantt or pie. In Markdown it is a
   * `mermaid` code fence.
   *
   * In sequence diagrams, a raw `;` or `#` ends the message or label text. A comma, or the
   * escapes `#59;` and `#35;`, keeps the text whole. A flowchart label with punctuation needs
   * quotes: `A["label (with) punctuation"]`.
   *
   * If a write returns a Mermaid parse warning, fix the fence and write it again.
   *
   * @example
   * ````md
   * ```mermaid
   * graph LR
   *   A[Start] --> B[End]
   * ```
   * ````
   */
  MermaidFence,
  /**
   * A read-only copy of a MirrorSource block from another page. Its src is the page name, and its
   * name is the block name.
   *
   * @example
   * ```mdx
   * <Mirror src="api-spec" name="auth-flow" />
   * ```
   */
  Mirror,
  /**
   * A block that is the source of truth for Mirror blocks. Each Mirror of it updates live as you
   * edit it.
   *
   * @example
   * ```mdx
   * <MirrorSource name="auth-flow">
   *
   * Shared content that other pages mirror.
   *
   * </MirrorSource>
   * ```
   */
  MirrorSource,
  /**
   * A block that aligns its content left, center, right or justified. In Markdown it is a
   * GitHub-style `<div align="center">`.
   *
   * @example
   * ```md
   * <div align="center">
   *
   * Centered text.
   *
   * </div>
   * ```
   */
  HtmlAlignBlock,
};

/** @lintignore read by the default components generator, not imported */
export const openKnowledge = {
  Callout: {
    category: 'content',
    icon: 'MessageSquareWarning',
    searchTerms: [
      'note',
      'tip',
      'important',
      'warning',
      'caution',
      'abstract',
      'info',
      'todo',
      'success',
      'question',
      'failure',
      'danger',
      'bug',
      'example',
      'quote',
      'alert',
      'admonition',
      'callout',
    ],
    props: {
      type: { defaultValue: 'note' },
      title: { shownAsText: true },
      icon: { advanced: true, iconPicker: true },
      color: { advanced: true, colorPicker: true },
      collapsible: { defaultValue: false, advanced: true },
      defaultOpen: {
        defaultValue: true,
        advanced: true,
        hideWhen: { prop: 'collapsible', matches: ['not-true'] },
      },
    },
  },
  img: {
    displayName: 'Image',
    category: 'media',
    icon: 'Image',
    searchTerms: ['image', 'zoom', 'picture', 'photo'],
    placeholder: { label: 'Add an image' },
    props: {
      src: { defaultValue: '', accept: ALLOWED_IMAGE_MIME_TYPES, autoFocus: true },
      width: { advanced: true },
      height: { advanced: true },
      srcset: { advanced: true },
      sizes: { advanced: true },
      loading: { defaultValue: 'lazy', advanced: true, omitOnDefault: true },
      title: { advanced: true },
      decoding: { defaultValue: 'auto', advanced: true, omitOnDefault: true },
      fetchpriority: { defaultValue: 'auto', advanced: true, omitOnDefault: true },
      crossorigin: { advanced: true, unsetChoice: true },
      referrerpolicy: { advanced: true },
      align: { defaultValue: 'center', omitOnDefault: true, hidden: true },
    },
  },
  video: {
    displayName: 'Video',
    category: 'media',
    icon: 'SquarePlay',
    searchTerms: ['video', 'media', 'player', 'mp4', 'webm', 'movie'],
    placeholder: { label: 'Add a video' },
    props: {
      src: { defaultValue: '', accept: ALLOWED_VIDEO_MIME_TYPES, autoFocus: true },
      controls: {
        defaultValue: true,
        advanced: true,
        omitOnDefault: true,
        hideWhen: { prop: 'src', matches: ['vimeo-url', 'loom-url'] },
      },
      autoplay: { advanced: true },
      poster: {
        advanced: true,
        accept: ALLOWED_IMAGE_MIME_TYPES,
        hideWhen: { prop: 'src', matches: ['vimeo-url', 'loom-url'] },
      },
      width: { advanced: true },
      height: { advanced: true },
      title: { advanced: true },
      muted: { advanced: true },
      loop: { advanced: true, hideWhen: { prop: 'src', matches: ['loom-url'] } },
      playsinline: {
        advanced: true,
        hideWhen: { prop: 'src', matches: ['vimeo-url', 'loom-url'] },
      },
      preload: {
        advanced: true,
        unsetChoice: true,
        unsetChoiceLabel: 'default',
        hideWhen: { prop: 'src', matches: ['youtube-url', 'vimeo-url', 'loom-url'] },
      },
      align: { defaultValue: 'center', omitOnDefault: true, hidden: true },
    },
  },
  audio: {
    displayName: 'Audio',
    category: 'media',
    icon: 'Volume2',
    searchTerms: ['audio', 'sound', 'music', 'mp3', 'podcast', 'player'],
    placeholder: { label: 'Add audio' },
    props: {
      src: { defaultValue: '', accept: ALLOWED_AUDIO_MIME_TYPES, autoFocus: true },
      controls: { defaultValue: true, advanced: true, omitOnDefault: true },
      autoplay: { advanced: true },
      title: { advanced: true },
      muted: { advanced: true },
      loop: { advanced: true },
      preload: { advanced: true, unsetChoice: true, unsetChoiceLabel: 'default' },
    },
  },
  Pdf: {
    displayName: 'PDF',
    category: 'media',
    icon: 'FileText',
    searchTerms: ['pdf', 'document', 'embed', 'pdfjs'],
    placeholder: { label: 'Add a PDF' },
    props: {
      src: { defaultValue: '', accept: ALLOWED_PDF_MIME_TYPES, autoFocus: true },
      title: { advanced: true },
      anchor: { advanced: true },
    },
  },
  Excalidraw: {
    category: 'embed',
    icon: 'PenTool',
    searchTerms: ['excalidraw', 'board', 'whiteboard', 'sketch', 'drawing', 'canvas'],
    props: {
      src: { autoFocus: true, boardPicker: true },
      title: { advanced: true },
    },
  },
  File: {
    category: 'media',
    icon: 'Paperclip',
    searchTerms: ['file', 'attachment', 'download', 'document', 'zip', 'docx', 'doc'],
    placeholder: { label: 'Add a file' },
    props: {
      src: { defaultValue: '', accept: ['*/*'], autoFocus: true },
    },
  },
  Embed: {
    category: 'embed',
    icon: 'AppWindow',
    searchTerms: ['embed', 'iframe', 'website', 'page', 'inline', 'frame', 'preview'],
    placeholder: { label: 'Embed a URL' },
    props: {
      src: { defaultValue: '', autoFocus: true },
      width: { advanced: true, cssLengthInput: true },
      height: { advanced: true, cssLengthInput: true },
      align: { defaultValue: 'center', omitOnDefault: true, hidden: true },
    },
  },
  Accordion: {
    category: 'content',
    icon: 'ChevronRight',
    searchTerms: [
      'accordion',
      'expandable',
      'details',
      'disclosure',
      'collapse',
      'fold',
      'toggle',
      'collapsible',
      'expand',
    ],
    legacyNames: ['Toggle'],
    props: {
      title: { shownAsText: true },
      defaultOpen: { defaultValue: false },
      icon: { advanced: true, iconPicker: true },
      description: { advanced: true, shownAsText: true },
      id: { advanced: true },
      name: { advanced: true },
    },
  },
  Tabs: {
    category: 'content',
    icon: 'LayoutPanelTop',
    searchTerms: ['tabs', 'tabbed', 'panels', 'tabgroup', 'switcher'],
    emptyChildName: 'Tab',
    props: {
      id: { advanced: true },
    },
  },
  Tab: {
    category: 'content',
    icon: 'PanelTop',
    searchTerms: ['tab', 'panel'],
    props: {
      label: { defaultValue: 'Tab', autoFocus: true },
      id: { advanced: true },
    },
  },
  Math: {
    category: 'content',
    icon: 'Sigma',
    searchTerms: ['math', 'latex', 'equation', 'formula', 'katex', 'tex'],
    props: {
      formula: { autoFocus: true, language: 'latex' },
      id: { advanced: true },
      language: { advanced: true },
    },
  },
  MermaidFence: {
    displayName: 'Mermaid',
    category: 'content',
    icon: 'Workflow',
    searchTerms: [
      'mermaid',
      'diagram',
      'flowchart',
      'graph',
      'sequence',
      'sequencediagram',
      'class',
      'state',
      'er',
      'erdiagram',
      'gantt',
      'pie',
      'chart',
    ],
    placeholder: { label: 'Add a Mermaid diagram' },
    props: {
      chart: { hidden: true },
    },
  },
  Mirror: {
    category: 'content',
    icon: 'CopyPlus',
    searchTerms: ['mirror', 'sync', 'synced', 'transclude', 'embed', 'reference', 'shared block'],
    props: {
      src: { autoFocus: true, documentPicker: true },
      name: { legacyNames: ['anchor'], mirrorSourcePicker: 'src' },
    },
  },
  MirrorSource: {
    category: 'content',
    icon: 'GitBranch',
    searchTerms: ['mirror source', 'sync source', 'source block', 'master block', 'shared'],
    props: {
      name: { autoFocus: true, legacyNames: ['id'] },
    },
  },
  HtmlAlignBlock: {
    displayName: 'Align block',
    category: 'content',
    icon: 'AlignCenter',
    searchTerms: ['align', 'center', 'centered', 'div'],
    props: {
      align: { defaultValue: 'center', unsetChoice: true },
      tag: { defaultValue: 'div', hidden: true },
      sourceAttrs: { defaultValue: '', hidden: true },
    },
  },
} satisfies Record<keyof typeof defaultComponents, DefaultComponentOverride>;

export function UnregisteredComponent(props: { children?: ReactNode }) {
  return <div className="prose-no-margin">{props.children}</div>;
}
