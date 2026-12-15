import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { AttachmentPathExample } from '@/components/settings/AttachmentPathExample';
import {
  ATTACHMENT_FALLBACK_FOLDER,
  type AttachmentPlacementMode,
  attachmentFolderProblemText,
  attachmentFolderTextFromPath,
  attachmentModeFromPath,
  attachmentModeTakesFolder,
  editedAttachmentFolderPathProblem,
  editedAttachmentPath,
  isAttachmentPlacementMode,
} from '@/components/settings/attachment-placement';
import {
  SettingSelectRow,
  SettingTextEditRow,
  settingFieldPick,
  settingPick,
} from '@/settings/kit/setting-rows';
import { SettingsActionGroup } from '@/settings/kit/settings-action-row';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import {
  type SettingChange,
  type SettingValue,
  settingDefault,
} from '@/settings/root/setting-names';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { BrainPreferencesPlaceholder } from './BrainSectionPlaceholders';

const DEFAULT_PICK = 'default';

const ATTACHMENTS = 'content.attachmentFolderPath';

type AttachmentFolder = SettingValue<typeof ATTACHMENTS>;

function folderRule(stored: string, mode: AttachmentPlacementMode): z.ZodType<string, string> {
  return z
    .string()
    .transform((typed) => (typed.trim() === '' ? attachmentFolderTextFromPath(stored) : typed))
    .superRefine((folder, context) => {
      const edited = editedAttachmentPath(stored, mode, folder);
      if (edited === stored) return;
      const problem = editedAttachmentFolderPathProblem(edited);
      if (problem === null) return;
      context.addIssue({ code: 'custom', message: attachmentFolderProblemText(problem) });
    })
    .transform((folder) => {
      const edited = editedAttachmentPath(stored, mode, folder);
      const normalized = attachmentFolderTextFromPath(edited);
      return editedAttachmentPath(stored, mode, normalized) === edited ? normalized : folder;
    });
}

function linksIntent(picked: string): SettingChange<'validation.links'> {
  return picked === 'off' || picked === 'on' ? { kind: 'set', value: picked } : { kind: 'reset' };
}

export interface BrainPreferencesSectionProps {
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

interface BrainPreferencesFormProps {
  readonly location: string;
  readonly open: () => void;
}

export function BrainPreferencesSection({
  location,
  open,
  unavailable,
}: BrainPreferencesSectionProps) {
  const settings = useSettingsRead(['validation.links', ATTACHMENTS]);
  if (settings.failed) return unavailable({ retry: settings.retry });
  if (!settings.ready) return <BrainPreferencesPlaceholder />;
  const form = { location, open };
  return (
    <div className="flex flex-col">
      <div role="status">
        <UnreadableSettingsNotice unreadable={settings.unreadable} />
      </div>
      <SettingsSectionStack>
        <BrainContentRulesForm {...form} />
        <BrainAttachmentsForm {...form} />
      </SettingsSectionStack>
    </div>
  );
}

function BrainContentRulesForm({ location, open }: BrainPreferencesFormProps) {
  const { t } = useLingui();
  const links = useSetting('validation.links');
  return (
    <SettingsSectionForm
      entry="filesAndLinks.contentRules"
      values={{ links: settingFieldPick(links, settingPick(links.entry, DEFAULT_PICK, String)) }}
      location={location}
      open={open}
    >
      <SettingsActionGroup>
        <SettingSelectRow
          setting="validation.links"
          name="links"
          entry="filesAndLinks.brokenLinks"
          defaultOption={{ value: DEFAULT_PICK, label: t`Default (Show)` }}
          options={[
            { value: 'off', label: t`Don't show` },
            { value: 'on', label: t`Show` },
          ]}
          intent={linksIntent}
        />
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}

function BrainAttachmentsForm({ location, open }: BrainPreferencesFormProps) {
  const folder = useSetting(ATTACHMENTS);
  return (
    <SettingsSectionForm
      entry="filesAndLinks.attachments"
      values={{
        mode: settingPick(folder.entry, DEFAULT_PICK, attachmentModeFromPath),
      }}
      location={location}
      open={open}
    >
      <BrainAttachmentsRows
        path={folder.source === 'chosen' ? folder.value : settingDefault(ATTACHMENTS)}
      />
    </SettingsSectionForm>
  );
}

function BrainAttachmentsRows({ path }: { readonly path: AttachmentFolder }) {
  const { t } = useLingui();
  const form = useFormContext<{ mode: string }>();
  const picked = useWatch({ control: form.control, name: 'mode' });
  const mode = isAttachmentPlacementMode(picked) ? picked : attachmentModeFromPath(path);
  const storedText = attachmentFolderTextFromPath(path);
  const folderForPick = (next: AttachmentPlacementMode): string => {
    const kept = folderRule(path, next).safeParse(storedText);
    return kept.success ? kept.data : ATTACHMENT_FALLBACK_FOLDER;
  };
  const modeIntent = (choice: string): SettingChange<typeof ATTACHMENTS> => {
    if (!isAttachmentPlacementMode(choice)) return { kind: 'reset' };
    const folder = attachmentModeTakesFolder(choice)
      ? folderForPick(choice)
      : ATTACHMENT_FALLBACK_FOLDER;
    return { kind: 'set', value: editedAttachmentPath(path, choice, folder) };
  };
  return (
    <SettingsActionGroup>
      <SettingSelectRow
        setting={ATTACHMENTS}
        name="mode"
        entry="filesAndLinks.attachmentLocation"
        defaultOption={{ value: DEFAULT_PICK, label: t`Default (Folder named after the file)` }}
        options={[
          { value: 'same-folder', label: t`Same folder as current file` },
          { value: 'content-root', label: t`Content root` },
          { value: 'current-folder-subfolder', label: t`Subfolder under current folder` },
          { value: 'content-root-folder', label: t`Fixed folder in content root` },
        ]}
        intent={modeIntent}
      />
      {attachmentModeTakesFolder(mode) ? (
        <BrainAttachmentFolderRow path={path} mode={mode} />
      ) : null}
    </SettingsActionGroup>
  );
}

function BrainAttachmentFolderRow({
  path,
  mode,
}: {
  readonly path: AttachmentFolder;
  readonly mode: AttachmentPlacementMode;
}) {
  const { t } = useLingui();
  const rule = folderRule(path, mode);
  return (
    <SettingTextEditRow
      setting={ATTACHMENTS}
      sourceNote="on-companion-row"
      entry="filesAndLinks.attachmentFolder"
      value={attachmentFolderTextFromPath(path)}
      editLabel={t`Edit folder`}
      kind="path"
      rule={rule}
      issueMessage={(issue) => issue.message}
      intent={(folder) => ({ kind: 'set', value: editedAttachmentPath(path, mode, folder) })}
      confirmation={(folder) => t`Attachment folder set to ${folder}`}
      failureWords={{
        refused: t`You don't have permission to change these settings.`,
        hidden: t`This brain is no longer available.`,
        unconfirmed: t`Couldn't confirm the change. Check the folder before trying again.`,
        failed: t`Couldn't save the changes. Try again.`,
      }}
      fieldExample={(typed) => {
        const checked = rule.safeParse(typed);
        if (!checked.success) return null;
        return <AttachmentPathExample path={editedAttachmentPath(path, mode, checked.data)} />;
      }}
    />
  );
}
