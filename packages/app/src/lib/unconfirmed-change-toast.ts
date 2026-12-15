import { type Notice, toast } from '@/lib/toast';

export function showUnconfirmedChange(
  message: Notice['title'],
  description?: Notice['description'],
): void {
  toast.show({
    title: message,
    tone: 'error',
    lifetime: { kind: 'until-closed' },
    description,
  });
}
