import { act, cleanup, within } from '@testing-library/react';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';

export function BannerToaster() {
  return <BaseToaster />;
}

function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

export function unmountBannerToasts(): void {
  cleanup();
  act(() => {
    toast.clearAll();
  });
}

export async function closeBannerToasts(): Promise<void> {
  unmountBannerToasts();
  await nextFrame();
}

export async function settleBannerToasts(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await nextFrame();
  });
}

export function closeToastButton(banner: HTMLElement): HTMLElement {
  return within(banner).getByRole('button', { name: 'Close toast' });
}
