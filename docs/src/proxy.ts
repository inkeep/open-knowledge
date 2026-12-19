import { type NextRequest, NextResponse } from 'next/server';
import { markdownRewrite } from './lib/accept-negotiation';
import { markdownHandlerForPage } from './lib/markdown-routes';
import { applyPublicHtmlPolicy } from './lib/static-script-policy';

const WWW_TO_APEX = new Map<string, string>([
  ['www.openknowledge.ai', 'openknowledge.ai'],
  ['www.openknowledge.com', 'openknowledge.com'],
]);
const RESOURCE_PATH =
  /^\/(?:\.well-known|api|download|html-preview|ingest|llms\.mdx|manifest\.webmanifest|og|updates|_next|_vercel)(?:\/|$)/;
const RESOURCE_FILE =
  /\.(?:mdx?|xml|txt|json|svg|png|jpe?g|gif|webp|avif|ico|pdf|woff2?|css|m?js|map|mp4|webm)\/?$/i;

function isDocumentRequest(request: NextRequest): boolean {
  return (
    (request.method === 'GET' || request.method === 'HEAD') && request.headers.get('rsc') !== '1'
  );
}

function publicHtmlResponse(request: NextRequest, response: NextResponse): NextResponse {
  if (isDocumentRequest(request)) {
    applyPublicHtmlPolicy(
      response.headers,
      request.headers,
      request.nextUrl.pathname,
      "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
    );
  }
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  const host = (request.headers.get('host') ?? request.nextUrl.host).split(':')[0];
  const apexHost = WWW_TO_APEX.get(host);
  const pathname = request.nextUrl.pathname;

  if (pathname.startsWith('/.well-known/')) {
    return NextResponse.next();
  }

  if (
    (pathname === '/continue' || pathname === '/continue/') &&
    isDocumentRequest(request) &&
    (request.nextUrl.search || pathname === '/continue/')
  ) {
    const url = new URL('/continue', request.nextUrl.origin);
    if (apexHost) url.hostname = apexHost;
    return NextResponse.redirect(url, {
      status: 307,
      headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
    });
  }

  if (apexHost) {
    const url = request.nextUrl.clone();
    url.hostname = apexHost;
    return NextResponse.redirect(url, 308);
  }

  const handler = markdownHandlerForPage(pathname);
  const negotiated = markdownRewrite(request, handler);
  if (negotiated) return negotiated;

  const response = NextResponse.next();
  return RESOURCE_PATH.test(pathname) || RESOURCE_FILE.test(pathname)
    ? response
    : publicHtmlResponse(request, response);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
