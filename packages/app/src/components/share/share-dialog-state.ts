import type { PublishTabFocus } from '@/components/publish/PublishTab';
import type { ShareRow } from '@/lib/share/share-people';

export type ShareTab = 'share' | 'publish';

export type RemovableShareRow = Extract<ShareRow, { kind: 'added' | 'invited' }>;

type PeopleView =
  | { readonly kind: 'share'; readonly removed: RemovableShareRow | null }
  | {
      readonly kind: 'all-people';
      readonly height: number;
      readonly removed: RemovableShareRow | null;
    };

export type ShareDialogView =
  | PeopleView
  | { readonly kind: 'publish'; readonly focus: PublishTabFocus }
  | { readonly kind: 'confirm-removal'; readonly row: RemovableShareRow; readonly over: PeopleView }
  | { readonly kind: 'confirm-unpublish' };

export type ShareDialogState =
  | { readonly kind: 'closed'; readonly lastView: ShareDialogView | null }
  | { readonly kind: 'open'; readonly documentPath: string; readonly view: ShareDialogView };

export type ShareDialogViewEvent =
  | { readonly kind: 'see-all-chosen'; readonly height: number }
  | { readonly kind: 'back-chosen' }
  | { readonly kind: 'removal-started'; readonly row: RemovableShareRow }
  | { readonly kind: 'removal-ended' }
  | { readonly kind: 'unpublish-started' }
  | { readonly kind: 'unpublish-ended'; readonly unpublished: boolean };

type ShareDialogClosing =
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'share-access-lost' }
  | { readonly kind: 'page-left' };

export type ShareDialogEvent =
  | { readonly kind: 'opened'; readonly documentPath: string; readonly tab: ShareTab }
  | ShareDialogClosing
  | { readonly kind: 'tab-chosen'; readonly tab: ShareTab }
  | ShareDialogViewEvent;

export const CLOSED_SHARE_DIALOG: ShareDialogState = { kind: 'closed', lastView: null };

export const SHARE_VIEW: ShareDialogView = { kind: 'share', removed: null };
const PUBLISH_VIEW: ShareDialogView = { kind: 'publish', focus: null };

function tabView(tab: ShareTab): ShareDialogView {
  return tab === 'share' ? SHARE_VIEW : PUBLISH_VIEW;
}

function transitionView(
  view: ShareDialogView,
  event: Exclude<ShareDialogEvent, ShareDialogClosing | { readonly kind: 'opened' }>,
): ShareDialogView {
  switch (event.kind) {
    case 'tab-chosen':
      return (view.kind === 'share' || view.kind === 'publish') && shareTabOf(view) !== event.tab
        ? tabView(event.tab)
        : view;
    case 'see-all-chosen':
      return view.kind === 'share'
        ? { kind: 'all-people', height: event.height, removed: null }
        : view;
    case 'back-chosen':
      return view.kind === 'all-people' ? SHARE_VIEW : view;
    case 'removal-started':
      return view.kind === 'share' || view.kind === 'all-people'
        ? { kind: 'confirm-removal', row: event.row, over: { ...view, removed: null } }
        : view;
    case 'removal-ended':
      return view.kind === 'confirm-removal' ? { ...view.over, removed: view.row } : view;
    case 'unpublish-started':
      return view.kind === 'publish' ? { kind: 'confirm-unpublish' } : view;
    case 'unpublish-ended':
      return view.kind === 'confirm-unpublish'
        ? { kind: 'publish', focus: event.unpublished ? 'primary' : 'unpublish' }
        : view;
    default:
      return event satisfies never;
  }
}

export function transitionShareDialog(
  state: ShareDialogState,
  event: ShareDialogEvent,
): ShareDialogState {
  switch (event.kind) {
    case 'opened':
      return { kind: 'open', documentPath: event.documentPath, view: tabView(event.tab) };
    case 'dismissed':
    case 'share-access-lost':
    case 'page-left':
      return state.kind === 'open' ? { kind: 'closed', lastView: state.view } : state;
    default: {
      if (state.kind === 'closed') return state;
      const view = transitionView(state.view, event);
      return view === state.view ? state : { ...state, view };
    }
  }
}

export function shareTabOf(view: ShareDialogView): ShareTab {
  return view.kind === 'publish' || view.kind === 'confirm-unpublish' ? 'publish' : 'share';
}

export function allPeopleHeightOf(view: ShareDialogView): number | null {
  if (view.kind === 'all-people') return view.height;
  if (view.kind === 'confirm-removal' && view.over.kind === 'all-people') return view.over.height;
  return null;
}
