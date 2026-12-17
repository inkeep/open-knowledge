import { getDocsGitHubStars } from '@/lib/github-stars';
import { ISOLATED } from '@/lib/site';

export async function GET(request: Request) {
  if (ISOLATED) return new Response(null, { status: 404 });
  if (new URL(request.url).search) return new Response(null, { status: 400 });
  const { stars, expiresAt } = await getDocsGitHubStars();
  const remaining = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const maxAge = stars === null ? Math.min(remaining, 60) : remaining;
  return Response.json(
    { stars },
    {
      headers: {
        'Cache-Control': `public, max-age=0, s-maxage=${maxAge}`,
      },
    },
  );
}
