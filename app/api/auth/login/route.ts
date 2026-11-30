import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceKey) {
  throw new Error('Missing Supabase environment variables');
}

const supabase = createClient(supabaseUrl, supabaseServiceKey);

export async function POST(request: NextRequest) {
  try {
    const { email, password } = await request.json();

    if (!email || !password) {
      return NextResponse.json(
        { success: false, message: 'Email and password are required' },
        { status: 400 }
      );
    }

    // Authenticate with Supabase Auth
    const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (authError || !authData.user) {
      // Check for email not confirmed error
      const errorMsg = authError?.message?.toLowerCase() || '';
      if (errorMsg.includes('email not confirmed') || errorMsg.includes('email_not_confirmed')) {
        return NextResponse.json(
          { success: false, message: 'Please check your email and click the confirmation link to activate your account.', code: 'email_not_confirmed' },
          { status: 403 }
        );
      }
      return NextResponse.json(
        { success: false, message: 'Invalid email or password' },
        { status: 401 }
      );
    }

    const userId = authData.user.id;

    // Check user's profile status
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('status, role')
      .eq('id', userId)
      .single();

    if (profileError || !profile) {
      return NextResponse.json(
        { success: false, message: 'User profile not found' },
        { status: 404 }
      );
    }

    // Check if user is approved
    // Workers must be approved to login
    // Hosts do not require approval and can login immediately
    if (profile.role === 'worker' && profile.status !== 'approved') {
      return NextResponse.json(
        {
          success: false,
          message: 'Your account is pending admin approval. You will be able to log in once approved.',
          status: profile.status,
        },
        { status: 403 }
      );
    }

    // Check if user is suspended
    if (profile.status === 'suspended') {
      return NextResponse.json(
        { success: false, message: 'Your account has been suspended' },
        { status: 403 }
      );
    }

    // Check if user is inactive
    if (profile.status === 'inactive') {
      return NextResponse.json(
        { success: false, message: 'Your account is inactive' },
        { status: 403 }
      );
    }

    // Return success with session data
    return NextResponse.json({
      success: true,
      message: 'Login successful',
      user: {
        id: userId,
        email: authData.user.email,
        role: profile.role,
      },
      session: authData.session,
    });
  } catch (error) {
    console.error('Login error:', error);
    return NextResponse.json(
      { success: false, message: 'An error occurred during login' },
      { status: 500 }
    );
  }
}
