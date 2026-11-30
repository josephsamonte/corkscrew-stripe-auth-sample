import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // Public paths - no auth needed
  const publicPaths = ['/browse', '/workers', '/bartenders', '/login', '/signup', '/forgot-password', '/reset-password', '/about', '/contact', '/faq', '/how-it-works', '/pricing', '/privacy', '/terms', '/host/auth/signup', '/auth/signup-confirmation', '/onboarding'];
  const publicApiPaths = ['/api/workers/available', '/api/workers/by-slug/', '/api/webhooks/', '/api/cron/'];

  const isPublic = publicPaths.some(path => pathname.startsWith(path)) || pathname === '/';
  const isPublicApi = publicApiPaths.some(path => pathname.startsWith(path));
  const isStaticAsset = pathname.startsWith('/_next') || pathname.startsWith('/favicon') || pathname.includes('.');

  if (isPublic || isPublicApi || isStaticAsset) {
    return NextResponse.next();
  }

  // For protected routes, check for session cookie
  // Note: This is a lightweight check - individual routes still verify auth server-side
  let response = NextResponse.next();

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            response.cookies.set(name, value, options);
          });
        },
      },
    }
  );

  const { data: { session } } = await supabase.auth.getSession();

  // If no session on a protected route, redirect to login
  if (!session && (pathname.startsWith('/host') || pathname.startsWith('/worker') || pathname.startsWith('/admin'))) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }

  return response;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
