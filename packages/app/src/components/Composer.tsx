import { useLingui } from '@lingui/react/macro';
import {
  type ClipboardEventHandler,
  type ComponentProps,
  createContext,
  type DragEvent,
  type ReactNode,
  type RefObject,
  use,
  useState,
} from 'react';
import { ComposerChatSettings } from '@/components/acp/new-chat-settings/ComposerChatSettings';
import {
  ComposerAddMenu,
  type ComposerAddMenuProps,
  ComposerCommandsMenuItem,
  ComposerFilesMenuItem,
  ComposerMentionMenuItem,
  ComposerTooltipProvider,
} from '@/components/ComposerAddMenu';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import { focusComposerInputOnCardPointer } from '@/components/focus-composer-on-card-pointer';
import {
  ComposerMentionInput,
  type ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import { consumeComposerFilePaste } from '@/editor/composer-attachment-paste';
import type { MentionPageSource } from '@/editor/composer-mention/composer-mention';
import {
  announcedCommands,
  type SlashCommandsSetting,
} from '@/editor/composer-mention/composer-slash-command';
import { collectAllFiles } from '@/lib/acp/image-attachment';
import { cn } from '@/lib/utils';

interface ComposerState {
  readonly empty: boolean;
  readonly commands: SlashCommandsSetting;
  readonly pages: MentionPageSource;
}

interface ComposerActions {
  readonly attachFiles: ((files: readonly File[]) => Promise<void> | void) | null;
}

interface ComposerMeta {
  readonly inputRef: RefObject<ComposerMentionInputHandle | null>;
}

interface ComposerContextValue {
  readonly state: ComposerState;
  readonly actions: ComposerActions;
  readonly meta: ComposerMeta;
}

const ComposerContext = createContext<ComposerContextValue | null>(null);

function useComposer(): ComposerContextValue {
  const composer = use(ComposerContext);
  if (composer === null)
    throw new Error('Composer parts must be rendered inside Composer.Provider');
  return composer;
}

function ComposerProvider({
  state,
  actions,
  meta,
  children,
}: ComposerContextValue & { children: ReactNode }): ReactNode {
  return (
    <ComposerContext value={{ state, actions, meta }}>
      <ComposerTooltipProvider>{children}</ComposerTooltipProvider>
    </ComposerContext>
  );
}

type FrameProps = Omit<
  ComponentProps<'div'>,
  | 'onMouseDown'
  | 'onPaste'
  | 'onPasteCapture'
  | 'onDragEnter'
  | 'onDragOver'
  | 'onDragLeave'
  | 'onDropCapture'
  | 'onDrop'
> & {
  readonly onPasteFiles: (files: readonly File[]) => void;
  readonly onDropFiles?: (files: readonly File[]) => void;
};

const FRAME_DROP_ACCEPT =
  'bg-[color-mix(in_oklab,var(--primary)_5%,var(--card))] outline-2 outline-dashed outline-offset-2 outline-primary';
const FRAME_DROP_REFUSE =
  'bg-[color-mix(in_oklab,var(--destructive)_5%,var(--card))] outline-2 outline-dashed outline-offset-2 outline-destructive/60';

function ComposerFrame({
  onPasteFiles,
  onDropFiles,
  className,
  children,
  ...props
}: FrameProps): ReactNode {
  const { t } = useLingui();
  const {
    actions,
    meta: { inputRef },
  } = useComposer();
  const [dragActive, setDragActive] = useState(false);
  const accepts = actions.attachFiles !== null;
  const onPaste: ClipboardEventHandler<HTMLDivElement> = (event) => {
    const files = consumeComposerFilePaste(event);
    if (files.length > 0) onPasteFiles(files);
  };
  const desktop = typeof window !== 'undefined' && window.okDesktop !== undefined;
  const showDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragActive(true);
  };
  const dropProps =
    onDropFiles === undefined
      ? {}
      : {
          onDragEnter: showDragOver,
          onDragOver: showDragOver,
          onDragLeave: (event: DragEvent<HTMLDivElement>) => {
            const next = event.relatedTarget;
            if (next instanceof Node && event.currentTarget.contains(next)) return;
            setDragActive(false);
          },
          onDropCapture: () => setDragActive(false),
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            if (!isExternalFileDrag(event)) return;
            event.preventDefault();
            const files = collectAllFiles(event.dataTransfer);
            if (files.length === 0) {
              inputRef.current?.refuseDrop(
                t`Folders and empty files can't be attached — drop the files themselves.`,
              );
              return;
            }
            onDropFiles(files);
          },
        };
  return (
    <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- pointer clicks only delegate focus to the composer's editable; keyboard users focus it directly (Tab or the composer shortcut).
      {...props}
      {...dropProps}
      onMouseDown={(event) => focusComposerInputOnCardPointer(event, inputRef)}
      onPasteCapture={desktop ? onPaste : undefined}
      onPaste={desktop ? undefined : onPaste}
      data-drag-active={dragActive ? (accepts ? 'accept' : 'refuse') : undefined}
      className={cn(
        'cursor-text transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50',
        className,
        dragActive && (accepts ? FRAME_DROP_ACCEPT : FRAME_DROP_REFUSE),
      )}
    >
      {children}
    </div>
  );
}

function ComposerInput(
  props: Omit<
    ComponentProps<typeof ComposerMentionInput>,
    'ref' | 'slashCommands' | 'mentionPages'
  >,
): ReactNode {
  const {
    state,
    meta: { inputRef },
  } = useComposer();
  return (
    <ComposerMentionInput
      {...props}
      ref={inputRef}
      slashCommands={state.commands}
      mentionPages={state.pages}
    />
  );
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function ComposerMenu(props: DistributiveOmit<ComposerAddMenuProps, 'composerRef'>): ReactNode {
  const {
    meta: { inputRef },
  } = useComposer();
  return <ComposerAddMenu {...props} composerRef={inputRef} />;
}

function ComposerAttachFiles({
  attachmentMode,
}: {
  attachmentMode?: 'embedded' | 'reference';
}): ReactNode {
  const { actions } = useComposer();
  if (actions.attachFiles === null) return null;
  return <ComposerFilesMenuItem onFiles={actions.attachFiles} attachmentMode={attachmentMode} />;
}

function ComposerMention(): ReactNode {
  const {
    state,
    meta: { inputRef },
  } = useComposer();
  if (state.pages.kind === 'none') return null;
  return <ComposerMentionMenuItem onSelect={() => inputRef.current?.openMentionPicker()} />;
}

function ComposerCommands(): ReactNode {
  const {
    state,
    meta: { inputRef },
  } = useComposer();
  const commands = announcedCommands(state.commands);
  if (!state.empty || commands === null || commands.length === 0) return null;
  return <ComposerCommandsMenuItem onSelect={() => inputRef.current?.openSlashCommandPicker()} />;
}

export const Composer = {
  Provider: ComposerProvider,
  Frame: ComposerFrame,
  Input: ComposerInput,
  AddMenu: ComposerMenu,
  AttachFiles: ComposerAttachFiles,
  Mention: ComposerMention,
  Commands: ComposerCommands,
  NewChatSettings: ComposerChatSettings,
};
