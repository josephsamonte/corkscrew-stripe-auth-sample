import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { getVerifiedUserId } from '@/lib/auth/server-auth';

export async function GET() {
  try {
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
              // Ignore errors in Server Components
            }
          },
        },
      }
    );

    // Get current session
    const userId = await getVerifiedUserId(supabase);

    if (!userId) {
      return NextResponse.json({ user: null });
    }

    // Get user profile
    const { data: profile, error } = await supabase
      .from('profiles')
      .select('id, email, first_name, last_name, phone_number, role, status, profile_photo_url')
      .eq('id', userId)
      .single();

    if (error || !profile) {
      return NextResponse.json({ user: null });
    }

    return NextResponse.json({
      user: {
        id: profile.id,
        email: profile.email,
        full_name: `${profile.first_name} ${profile.last_name}`.trim(),
        first_name: profile.first_name,
        last_name: profile.last_name,
        phone: profile.phone_number,
        role: profile.role,
        status: profile.status,
        profile_photo_url: profile.profile_photo_url,
      },
    });
  } catch (error) {
    console.error('Get user error:', error);
    return NextResponse.json({ user: null });
  }
}
