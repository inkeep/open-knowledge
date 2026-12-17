import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { FilePlus, FileText, Folder, PlusIcon } from 'lucide-react';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { HomeAgentChatPage } from '@/components/home/agent-chat/HomeAgentChatPage';
import { BrainCardList } from '@/components/home/BrainCard';
import { HomeBlobStage } from '@/components/home/blob/HomeBlobStage';
import { useHomeBlob } from '@/components/home/blob/use-home-blob';
import { HomeComposer } from '@/components/home/composer/HomeComposer';
import { EMPTY_HOME_HEADING_CLASS, EmptyHome, EmptyHomeWelcome } from '@/components/home/EmptyHome';
import { EmptyHomeCard, EmptyHomeCards } from '@/components/home/EmptyHomeCard';
import { HomeAction, HomeActions } from '@/components/home/HomeActions';
import { HOME_GREETING_CLASS } from '@/components/home/home-heading';
import {
  JUMP_BACK_IN_CARDS,
  JumpBackIn,
  JumpBackInPlaceholders,
} from '@/components/home/JumpBackIn';
import { EarlierVersionNotice } from '@/components/home/upgrade/EarlierVersionNotice';
import { useEarlierVersion } from '@/components/home/upgrade/use-earlier-version';
import { useGreeting } from '@/components/home/use-greeting';
import { WebNewDocumentDialog } from '@/components/launcher/WebNewDocumentDialog';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { ArrivalHeading } from './ArrivalHeading';
import { takeArrivalFocus } from './brain-switch';
import { ShellLoadError } from './ShellLoadError';
import { ShellPageColumn } from './ShellPage';
import { ThisMacArrivalNotice } from './ThisMacArrivalNotice';
import { ThisMacBrainCard } from './ThisMacBrainCard';
import { brainAvailabilityShape } from './this-mac-brain-availability';
import type {
  AccountSignInAction,
  BrainsReadFailed,
  ThisMacBrainCardInputs,
  ThisMacHomeInputs,
} from './this-mac-home-inputs';
import { useShellLeaving } from './use-shell-location';
import { type ListedBrain, listedByRecent } from './use-this-computer-brains';

function takesNewFiles({ brain }: ListedBrain): boolean {
  return brainAvailabilityShape(brain.availability).takesNewFiles;
}

function useNoteFocusOnLeave(focusLeft: RefObject<boolean>) {
  useLayoutEffect(
    () => () => {
      if (document.activeElement !== document.body) focusLeft.current = true;
    },
    [focusLeft],
  );
}

function useFocusHeadingAfterLeave(
  page: RefObject<HTMLElement | null>,
  focusLeftRef: RefObject<boolean>,
) {
  useLayoutEffect(() => {
    if (!focusLeftRef.current) return;
    focusLeftRef.current = false;
    if (document.activeElement !== document.body) return;
    page.current?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
  });
}

function ReadingHeading({
  focusLeft,
  homePath,
  children,
}: {
  focusLeft: RefObject<boolean>;
  homePath: string;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const leaving = useShellLeaving();
  useNoteFocusOnLeave(focusLeft);
  useEffect(() => {
    if (leaving) return;
    if (takeArrivalFocus(homePath) === 'heading') heading.current?.focus({ preventScroll: true });
  }, [homePath, leaving]);
  return (
    <h1 ref={heading} tabIndex={-1} className={HOME_GREETING_CLASS}>
      {children}
    </h1>
  );
}

function ArrivalNotice({
  focusLeft,
  ...notice
}: ComponentProps<typeof ThisMacArrivalNotice> & { focusLeft: RefObject<boolean> }) {
  useNoteFocusOnLeave(focusLeft);
  return <ThisMacArrivalNotice {...notice} />;
}

export function ThisMacHome({
  brains,
  personName,
  homePath,
  arrival,
  dismissArrival,
  newFileIn,
  askIn,
  newBrain,
  openFolder,
  openFile,
  signIn,
  ...cardInputs
}: ThisMacHomeInputs) {
  const page = useRef<HTMLElement>(null);
  const focusLeft = useRef(false);
  useFocusHeadingAfterLeave(page, focusLeft);

  const failedRead = brains !== null && 'tryAgain' in brains ? brains : null;
  const listed = brains === null || 'tryAgain' in brains ? null : brains;
  const empty = listed !== null && listed.length === 0;
  const shownArrival =
    arrival?.kind === 'migrate-projects' ||
    (arrival?.kind === 'folder-needs-sign-in' && signIn === undefined)
      ? null
      : arrival;
  const finishMigration = arrival?.kind === 'migrate-projects' ? dismissArrival : undefined;
  const signInOnNotice = shownArrival?.kind === 'folder-needs-sign-in';

  return (
    <HomeAgentChatPage ref={page} home={{ host: 'device' }} className="overflow-y-auto">
      <div className="relative z-10 mx-auto w-full max-w-3xl px-6 pt-12 empty:hidden">
        {shownArrival === null ? null : (
          <ArrivalNotice
            focusLeft={focusLeft}
            arrival={shownArrival}
            homeDirectory={cardInputs.homeDirectory}
            platform={cardInputs.platform}
            openFolder={openFolder}
            signIn={signIn}
            dismiss={dismissArrival}
          />
        )}
      </div>
      {empty ? (
        <EmptyThisMacHome
          focusLeft={focusLeft}
          finishMigration={finishMigration}
          homePath={homePath}
          newBrain={newBrain}
          openFolder={openFolder}
          openFile={openFile}
          signIn={signInOnNotice ? undefined : signIn}
        />
      ) : (
        <ThisMacHomeWithBrains
          page={page}
          finishMigration={finishMigration}
          focusLeft={focusLeft}
          brains={listed === null ? null : listedByRecent(listed)}
          failedRead={failedRead}
          personName={personName}
          homePath={homePath}
          noticeAbove={shownArrival !== null}
          newFileIn={newFileIn}
          askIn={askIn}
          newBrain={newBrain}
          openFolder={openFolder}
          openFile={openFile}
          cardInputs={cardInputs}
        />
      )}
    </HomeAgentChatPage>
  );
}

function ThisMacHomeWithBrains({
  page,
  finishMigration,
  focusLeft,
  brains,
  failedRead,
  personName,
  homePath,
  noticeAbove,
  newFileIn,
  askIn,
  newBrain,
  openFolder,
  openFile,
  cardInputs,
}: {
  page: RefObject<HTMLElement | null>;
  finishMigration: (() => void) | undefined;
  focusLeft: RefObject<boolean>;
  brains: readonly ListedBrain[] | null;
  failedRead: BrainsReadFailed | null;
  personName: string | null;
  homePath: string;
  noticeAbove: boolean;
  newFileIn: (brainId: string) => void;
  askIn: (brainId: string) => void;
  newBrain: () => void;
  openFolder: () => void;
  openFile: () => void;
  cardInputs: ThisMacBrainCardInputs;
}) {
  useNoteFocusOnLeave(focusLeft);
  const router = useRouter();
  const blob = useHomeBlob();
  const pickerFocusLeft = useRef(false);
  useFocusHeadingAfterLeave(page, pickerFocusLeft);
  const greeting = useGreeting(personName ?? '');
  const [now] = useState(() => Date.now());
  const [newFileOpen, setNewFileOpen] = useState(false);
  const newFile = useRef<HTMLButtonElement>(null);
  const writable = brains === null ? [] : brains.filter(takesNewFiles);
  const reading = brains === null && failedRead === null;
  return (
    <ShellPageColumn className={cn('my-auto gap-8', noticeAbove && 'py-8')}>
      {reading ? (
        <ReadingHeading focusLeft={focusLeft} homePath={homePath}>
          {greeting}
        </ReadingHeading>
      ) : (
        <ArrivalHeading brainPath={homePath} className={HOME_GREETING_CLASS}>
          {greeting}
        </ArrivalHeading>
      )}
      <HomeComposer
        blob={blob}
        finishMigration={finishMigration}
        brains={writable.map(({ brain }) => ({
          id: brain.id,
          name: brain.name,
          acceptsTerminalCli: brain.availability.kind === 'available' && brain.folder !== null,
          path: router.buildLocation({
            to: '/this-device/$brainId/',
            params: { brainId: brain.id },
          }).pathname,
        }))}
        onOpen={(brain) => askIn(brain.id)}
      />
      <HomeActions>
        {writable.length === 0 ? null : (
          <HomeAction ref={newFile} icon={FilePlus} onClick={() => setNewFileOpen(true)}>
            <Trans>New file</Trans>
          </HomeAction>
        )}
        <HomeAction icon={PlusIcon} onClick={() => newBrain()}>
          <Trans>New brain</Trans>
        </HomeAction>
        <HomeAction icon={Folder} onClick={() => openFolder()}>
          <Trans>Open folder</Trans>
        </HomeAction>
        <HomeAction icon={FileText} onClick={() => openFile()}>
          <Trans>Open file</Trans>
        </HomeAction>
      </HomeActions>
      <JumpBackIn>
        {failedRead !== null ? (
          <BrainsNotLoaded focusLeft={focusLeft} failedRead={failedRead} />
        ) : brains === null ? (
          <JumpBackInPlaceholders />
        ) : (
          <HomeBlobStage blob={blob} onRageStreak={blob.run}>
            <BrainCardList>
              {brains.slice(0, JUMP_BACK_IN_CARDS).map(({ brain, lastOpenedAt }) => (
                <ThisMacBrainCard
                  key={brain.id}
                  brain={brain}
                  openedAt={lastOpenedAt}
                  now={now}
                  {...cardInputs}
                />
              ))}
            </BrainCardList>
          </HomeBlobStage>
        )}
      </JumpBackIn>
      {writable.length === 0 && !newFileOpen ? null : (
        <WebNewDocumentDialog
          open={newFileOpen}
          onOpenChange={(open) => {
            if (!open && newFile.current === null) pickerFocusLeft.current = true;
            setNewFileOpen(open);
          }}
          brains={writable.map(({ brain }) => ({
            brainId: brain.id,
            name: brain.name,
            workspaceName: '',
            path: router.buildLocation({
              to: '/this-device/$brainId/',
              params: { brainId: brain.id },
            }).href,
          }))}
          showWorkspaceNames={false}
          returnFocusRef={newFile}
          onChoose={(brain) => {
            setNewFileOpen(false);
            newFileIn(brain.brainId);
          }}
        />
      )}
    </ShellPageColumn>
  );
}

function BrainsNotLoaded({
  focusLeft,
  failedRead,
}: {
  focusLeft: RefObject<boolean>;
  failedRead: BrainsReadFailed;
}) {
  useNoteFocusOnLeave(focusLeft);
  return (
    <ShellLoadError
      message={<Trans>Brains couldn't be loaded.</Trans>}
      onRetry={() => failedRead.tryAgain()}
      worksOffline
    />
  );
}

function EmptyThisMacHome({
  finishMigration,
  focusLeft,
  homePath,
  newBrain,
  openFolder,
  openFile,
  signIn,
}: Pick<ThisMacHomeInputs, 'homePath' | 'newBrain' | 'openFolder' | 'openFile'> & {
  finishMigration: (() => void) | undefined;
  focusLeft: RefObject<boolean>;
  signIn: AccountSignInAction | undefined;
}) {
  useNoteFocusOnLeave(focusLeft);
  const earlier = useEarlierVersion();
  return (
    <EmptyHome
      heading={
        <ArrivalHeading brainPath={homePath} className={EMPTY_HOME_HEADING_CLASS}>
          <EmptyHomeWelcome />
        </ArrivalHeading>
      }
    >
      {earlier.shown && !finishMigration ? (
        <EarlierVersionNotice onDismiss={earlier.dismiss} />
      ) : null}
      <HomeComposer
        brains={[]}
        onOpen={() => {}}
        seedText={earlier.prefill}
        onChatStarted={earlier.shown ? earlier.dismiss : undefined}
        finishMigration={finishMigration}
      />
      <EmptyHomeCards>
        <EmptyHomeCard
          icon={PlusIcon}
          title={<Trans>New brain</Trans>}
          description={<Trans>Start a new brain from scratch.</Trans>}
          onClick={() => newBrain()}
        />
        <EmptyHomeCard
          icon={Folder}
          title={<Trans>Open folder</Trans>}
          description={<Trans>Turn a folder on this computer into a brain.</Trans>}
          onClick={() => openFolder()}
        />
        <EmptyHomeCard
          icon={FileText}
          title={<Trans>Open file</Trans>}
          description={<Trans>Open a single Markdown file.</Trans>}
          onClick={() => openFile()}
        />
      </EmptyHomeCards>
      {signIn === undefined ? null : <SignInLine focusLeft={focusLeft} signIn={signIn} />}
    </EmptyHome>
  );
}

function SignInLine({
  focusLeft,
  signIn,
}: {
  focusLeft: RefObject<boolean>;
  signIn: AccountSignInAction;
}) {
  const { t } = useLingui();
  useNoteFocusOnLeave(focusLeft);
  return (
    <p className="flex flex-wrap items-center justify-center gap-x-1.5 text-muted-foreground text-sm">
      <span role="status">
        {signIn.browserWaiting
          ? t`Continue in your browser to sign in`
          : t`Have an OpenKnowledge account?`}
      </span>
      <Button
        variant="link"
        // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and this link's border shows at rest too, so only an outline marks keyboard focus.
        className="-ms-2.5 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
        onClick={() => (signIn.waiting ? signIn.stopWaiting() : signIn.start())}
      >
        {signIn.waiting ? t`Cancel` : t`Sign in`}
      </Button>
    </p>
  );
}
