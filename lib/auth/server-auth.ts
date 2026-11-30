// Server-side auth helpers.
// Never trust the Supabase getSession() call on the server: it reads the session
// straight from the request cookie without verifying it. These helpers verify
// the user before returning anything.

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Return the verified user id (JWT `sub`) for the request, or null.
 * Uses getClaims(), which verifies the access token's signature (or falls back
 * to the Auth server when the project uses a legacy JWT secret).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getVerifiedUserId(supabase: SupabaseClient<any, any, any>): Promise<string | null> {
  try {
    const { data, error } = await supabase.auth.getClaims();
    if (error || !data?.claims?.sub) return null;
    return data.claims.sub;
  } catch {
    return null;
  }
}

/**
 * Return the verified user's id and email, or null.
 * Uses getUser(), which asks the Supabase Auth server. Use this wherever the
 * email matters (admin checks), since it is a network call.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getVerifiedUser(supabase: SupabaseClient<any, any, any>): Promise<{ id: string; email: string | null } | null> {
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error || !data?.user) return null;
    return { id: data.user.id, email: data.user.email ?? null };
  } catch {
    return null;
  }
}
