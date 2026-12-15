import { reviewedHtmlPreviews } from '@/lib/html-preview-catalogue';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return [...reviewedHtmlPreviews().keys()].map((id) => ({ id }));
}

export async function GET(_: Request, { params }: RouteContext<'/html-preview/[id]'>) {
  const { id } = await params;
  const preview = reviewedHtmlPreviews().get(id);
  if (!preview) return new Response(null, { status: 404 });
  return new Response(preview.html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': preview.policy,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    },
  });
}
