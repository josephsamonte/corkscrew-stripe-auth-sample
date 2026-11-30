// Admin authentication utilities
// Checks if a user is an admin based on email address

import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { getVerifiedUser } from './server-auth';

/**
 * Verify that the current request is from an authenticated admin user.
 * Use at the top of admin API route handlers.
 */
export async function verifyAdminRequest(): Promise<{ authorized: boolean; error?: NextResponse }> {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cookiesToSet) {
          try { cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); } catch {}
        },
      },
    }
  );

  const user = await getVerifiedUser(supabase);

  if (!user) {
    return { authorized: false, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  if (!isAdminEmail(user.email)) {
    return { authorized: false, error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }

  return { authorized: true };
}

/**
 * Check if a user is an admin
 * @param user - User object with email property (can be null/undefined)
 * @returns True if user is an admin, false otherwise
 */
export async function checkAdminAuth(user: any): Promise<boolean> {
  // Handle null/undefined user
  if (!user || !user.email) {
    return false;
  }

  // Get admin email from environment
  const adminEmail = process.env.ADMIN_EMAIL;

  if (!adminEmail) {
    console.error('ADMIN_EMAIL environment variable is not set');
    return false;
  }

  // Case-insensitive email comparison
  const userEmail = user.email.toLowerCase().trim();
  const adminEmailLower = adminEmail.toLowerCase().trim();

  return userEmail === adminEmailLower;
}

/**
 * Synchronous version for middleware and edge cases
 * @param userEmail - User email string
 * @returns True if email matches admin email, false otherwise
 */
export function isAdminEmail(userEmail: string | null | undefined): boolean {
  if (!userEmail) {
    return false;
  }

  const adminEmail = process.env.ADMIN_EMAIL;

  if (!adminEmail) {
    console.error('ADMIN_EMAIL environment variable is not set');
    return false;
  }

  // Case-insensitive email comparison
  const emailLower = userEmail.toLowerCase().trim();
  const adminEmailLower = adminEmail.toLowerCase().trim();

  return emailLower === adminEmailLower;
}
