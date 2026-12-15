import { Activity, use, useLayoutEffect, useRef } from 'react';
import { AppBody } from '@/App';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { NoteWindowMainActionReceiver } from '@/components/NoteWindowMainActionReceiver';
import { EditorHiddenContext } from '@/lib/editor-hidden';

export function EditorActivityRoute({ editorShown }: { readonly editorShown: boolean }) {
  const headerHost = use(AppHeaderHostContext);
  const hiddenHeaderHost = headerHost === null ? null : { ...headerHost, slots: null };
  const editorHidden = useRef(!editorShown);
  // STOP: a layout Effect, so the flag flips before the hidden subtree's passive cleanups read it (TerminalPanel keeps its shell running on a hide).
  useLayoutEffect(() => {
    editorHidden.current = !editorShown;
  }, [editorShown]);
  return (
    <>
      <Activity mode={editorShown ? 'visible' : 'hidden'}>
        <EditorHiddenContext value={editorHidden}>
          <AppHeaderHostContext value={editorShown ? headerHost : hiddenHeaderHost}>
            <AppBody />
          </AppHeaderHostContext>
        </EditorHiddenContext>
      </Activity>
      <NoteWindowMainActionReceiver editorShown={editorShown} />
    </>
  );
}
