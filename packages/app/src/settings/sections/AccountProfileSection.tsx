import { ACCOUNT_NAME_MAX_LENGTH, decideCustomName } from '@inkeep/openknowledge-core/account-name';
import type { CloudAccountImageSource } from '@inkeep/openknowledge-core/cloud-constants';
import { type PublicApiOutputs, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Trash2Icon } from 'lucide-react';
import type { z } from 'zod';
import { renderEntityName } from '@/components/entity-name';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Button } from '@/components/ui/base-button';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { accountProfileWrite, type SettingsWriteHost } from '@/lib/data/settings-write';
import {
  useCommittedSetting,
  usePendingSetting,
  useSettingsWrite,
} from '@/lib/data/use-settings-write';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { operationTextRule } from '@/settings/kit/operation-rule';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsTextEditRow } from '@/settings/kit/settings-text-edit-row';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { profilePictureChoice } from './profile-picture';

type SignedInAccount = PublicApiOutputs['me']['get'];

export interface AccountProfileSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'account'>;
  readonly account: SignedInAccount;
  readonly location: string;
  readonly open: () => void;
}

export function AccountProfilePlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        {[['picture', 'name', 'email'], ['delete']].map((rows) => (
          <div key={rows[0]} className="flex flex-col gap-4">
            <Skeleton className="h-5 w-32" />
            <SettingsActionGroup>
              {rows.map((row) => (
                <SettingsActionRowSkeleton key={row} />
              ))}
            </SettingsActionGroup>
          </div>
        ))}
      </div>
    </SettingsSearchLoading>
  );
}

export function AccountProfileSection(props: AccountProfileSectionProps) {
  return <ProfileDetails key={props.scope.accountId} {...props} />;
}

const ACCOUNT_NAME_CHARACTERS = operationTextRule(publicApiContract.me.update, 'name');

const accountNameRule: z.ZodType<string, string> = ACCOUNT_NAME_CHARACTERS.superRefine(
  (typed, context) => {
    if (decideCustomName(typed, undefined).kind !== 'too_long') return;
    context.addIssue({
      code: 'too_big',
      origin: 'string',
      maximum: ACCOUNT_NAME_MAX_LENGTH,
      input: typed,
    });
  },
);

interface PictureAction {
  readonly name: string;
  readonly confirmation: string;
  readonly next: CloudAccountImageSource;
}

interface PictureRow {
  readonly image: string | null;
  readonly note: string;
  readonly action: PictureAction;
}

function usePictureRow(
  account: SignedInAccount,
  source: CloudAccountImageSource | null,
): PictureRow | null {
  const { t } = useLingui();
  if (source === null) return null;
  if (source === 'sign_in') {
    return {
      image: account.image,
      note: t`From the account you last signed in with`,
      action: {
        name: t`Use default picture`,
        confirmation: t`Using default picture`,
        next: 'default',
      },
    };
  }
  return {
    image: null,
    note: t`Hidden, so people see your initial`,
    action: {
      name: t`Use your sign-in picture`,
      confirmation: t`Using your sign-in picture`,
      next: 'sign_in',
    },
  };
}

function ProfilePictureRow({ host, scope, account, location, open }: AccountProfileSectionProps) {
  const { t } = useLingui();
  const write = useSettingsWrite(host, accountProfileWrite, scope, {
    setting: t`Profile picture`,
    location,
    open,
  });
  const committed = useCommittedSetting(accountProfileWrite, scope, 'imageSource');
  const pending = usePendingSetting(accountProfileWrite, scope, 'imageSource');
  const offered = profilePictureChoice(account.imageSource);
  const chosen = offered === null ? null : (profilePictureChoice(committed) ?? offered);
  const awaitingPicture = chosen === 'sign_in' && pending !== undefined;
  const row = usePictureRow(account, awaitingPicture ? 'default' : chosen);
  if (row === null) return null;
  const { action } = row;
  const removes = action.next === 'default';
  return (
    <SettingsActionRow
      entry="profile.picture"
      action={
        <div className="flex items-center gap-3">
          <PersonAvatar
            seed={account.email}
            name={account.name}
            image={row.image}
            className="size-8"
          />
          <Button
            type="button"
            variant={removes ? 'ghost' : 'outline-mono'}
            size={removes ? 'icon-sm' : 'sm'}
            aria-label={removes ? action.name : undefined}
            disabled={awaitingPicture}
            focusableWhenDisabled={awaitingPicture}
            aria-busy={awaitingPicture}
            onClick={() =>
              write.commit({ imageSource: action.next }, { confirmation: action.confirmation })
            }
          >
            {removes ? (
              <Trash2Icon aria-hidden="true" />
            ) : (
              <>
                {awaitingPicture ? <Spinner aria-hidden="true" /> : null}
                <span>{action.name}</span>
              </>
            )}
          </Button>
        </div>
      }
    >
      <SettingsRowLabel description={row.note} />
    </SettingsActionRow>
  );
}

function ProfileDetails(props: AccountProfileSectionProps) {
  const { t } = useLingui();
  const { host, scope, account, location, open } = props;
  const maximum = ACCOUNT_NAME_MAX_LENGTH;
  return (
    <SettingsSectionLayout entry="profile.details">
      <SettingsActionGroup>
        <ProfilePictureRow {...props} />
        <SettingsTextEditRow
          entry="profile.name"
          value={account.name}
          editLabel={t`Edit name`}
          binding={{ host, write: accountProfileWrite, scope }}
          location={location}
          open={open}
          rule={accountNameRule}
          issueMessage={(issue) =>
            issue.code === 'too_big'
              ? t`Keep the name to ${maximum} characters or fewer.`
              : t`Use visible characters, with no line breaks or hidden formatting characters.`
          }
          intent={(typed) => ({ name: typed.trim(), shownName: account.name })}
          confirmation={(typed) => {
            const shown = typed.trim();
            return shown === ''
              ? t`Name set to your sign-in name`
              : renderLocalizedMessage(msg({ message: 'Name set to {shown}' }), {
                  shown: renderEntityName(shown),
                });
          }}
          failureWords={{
            refused: t`You can't change your profile right now.`,
            hidden: t`Your account is unavailable. Reload the page.`,
            unconfirmed: t`Couldn't confirm the change. Check your profile before trying again.`,
            failed: t`Couldn't save the changes. Try again.`,
          }}
          fieldDescription={t`Leave this blank to use the name from your sign-in`}
          autoComplete="nickname"
        />
        <SettingsReadOnlyRow entry="profile.email">{account.email}</SettingsReadOnlyRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}
