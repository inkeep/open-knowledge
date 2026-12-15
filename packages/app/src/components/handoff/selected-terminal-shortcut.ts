import type { ActiveTerminalInputDetail } from './terminal-input-events';

export type SelectedTerminalShortcut = Pick<
  ActiveTerminalInputDetail,
  'text' | 'passage' | 'scratchText'
>;

type Pane = 'terminal' | 'agents';
type Receiver = (selection: SelectedTerminalShortcut) => boolean | Promise<unknown>;

export type SelectedTerminalShortcutHandoff = ReturnType<
  typeof createSelectedTerminalShortcutHandoff
>;

export function createSelectedTerminalShortcutHandoff() {
  const subscribers = new Map<Pane, Receiver>();
  const pending = new Set<{ selection: SelectedTerminalShortcut; remainingPanes: Set<Pane> }>();
  let waitingForLaunch = false;

  function drain() {
    if (waitingForLaunch) return;
    for (const request of pending) {
      let accepted: ReturnType<Receiver> = false;
      let allPanesSubscribed = true;
      for (const pane of request.remainingPanes) {
        const receive = subscribers.get(pane);
        if (receive === undefined) {
          allPanesSubscribed = false;
          continue;
        }
        accepted = receive(request.selection);
        if (accepted !== false) break;
      }

      if (accepted === false && !allPanesSubscribed) return;
      pending.delete(request);
      if (typeof accepted === 'boolean') continue;

      waitingForLaunch = true;
      const resume = () => {
        waitingForLaunch = false;
        drain();
      };
      void accepted.then(resume, resume);
      return;
    }
  }

  return {
    hold(selection: SelectedTerminalShortcut, panes: readonly Pane[]): boolean {
      if (panes.every((pane) => subscribers.has(pane))) return false;
      pending.add({ selection, remainingPanes: new Set(panes) });
      drain();
      return true;
    },
    subscribe(pane: Pane, receive: Receiver) {
      subscribers.set(pane, receive);
      drain();
      return () => {
        if (subscribers.get(pane) === receive) subscribers.delete(pane);
      };
    },
    cancel(pane: Pane) {
      for (const request of pending) {
        request.remainingPanes.delete(pane);
        if (request.remainingPanes.size === 0) pending.delete(request);
      }
      queueMicrotask(drain);
    },
    clear() {
      pending.clear();
    },
  };
}
