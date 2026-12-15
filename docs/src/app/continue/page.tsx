import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: { absolute: 'Return to OpenKnowledge' },
  robots: { index: false, follow: false },
};

export default function ContinuePage() {
  return (
    <main className="mx-auto max-w-xl px-6 py-24">
      <h1 className="font-semibold text-2xl tracking-tight">You&rsquo;re all set.</h1>
      <p className="mt-2 text-pretty">Return to OpenKnowledge. You can close this tab.</p>
    </main>
  );
}
