// Authentication guard utilities for preventing logged-in users from accessing auth pages
// Uses the same Supabase SSR pattern as dashboard layouts

import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

/**
 * Check if user is authenticated and get their role
 * Returns null if not authenticated, otherwise returns user data
 */
export async function getAuthenticatedUser() {
  const cookieStore = await cookies();

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // The `setAll` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing
            // user sessions.
          }
        },
      },
    }
  );

  const { data: { session } } = await supabase.auth.getSession();

  if (!session) return null;

  // Get user profile to determine role
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, role, first_name, last_name, email')
    .eq('id', session.user.id)
    .single();

  return {
    id: session.user.id,
    email: session.user.email,
    profile: profile || null,
  };
}

/**
 * Redirect authenticated users to their dashboard
 * Call this in auth pages (signup/login)
 */
export async function redirectIfAuthenticated() {
  const user = await getAuthenticatedUser();

  if (user) {
    // User is already logged in - redirect to friendly message page
    redirect('/auth/already-logged-in');
  }
}
