import { Trans } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { FileTextIcon } from 'lucide-react';
import { useId } from 'react';
import { SidebarGroupContent, SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import {
  ShellSidebarExpandedGroup,
  ShellSidebarGroupLabel,
  ShellSidebarMenuButton,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { isPlainActivation, openSharedFile } from './brain-switch';
import { sharedFileHref, sharedFileTarget } from './shared-file-target';
import { type SharedFile, useIsSharedFileOpen } from './shared-files';

export function ShellSharedFileList({ files }: { files: readonly SharedFile[] }) {
  const { railed } = useShellSidebar();
  const labelId = useId();
  if (files.length === 0 || railed) return null;
  return (
    <ShellSidebarExpandedGroup>
      <ShellSidebarGroupLabel id={labelId}>
        <Trans>Shared with you</Trans>
      </ShellSidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu aria-labelledby={labelId}>
          {files.map((file) => (
            <SharedFileRow key={file.id} file={file} />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </ShellSidebarExpandedGroup>
  );
}

function SharedFileRow({ file }: { file: SharedFile }) {
  const router = useRouter();
  const isOpen = useIsSharedFileOpen();
  const target = sharedFileTarget(file.url);
  if (target === null) return null;
  const current = isOpen(target);
  const href = sharedFileHref(target);
  return (
    <SidebarMenuItem>
      <ShellSidebarMenuButton
        isActive={current}
        render={
          <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the menu button's children into this anchor.
            href={href}
            aria-current={current ? 'page' : undefined}
            onClick={(event) => {
              if (!isPlainActivation(event)) return;
              event.preventDefault();
              void openSharedFile(router, {
                ...target,
                name: file.title,
                focus: 'stay',
              });
            }}
          />
        }
      >
        <FileTextIcon aria-hidden="true" />
        <span className="truncate">{file.title}</span>
      </ShellSidebarMenuButton>
    </SidebarMenuItem>
  );
}
