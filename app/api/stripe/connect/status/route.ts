import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import Stripe from 'stripe';
import { getVerifiedUserId } from '@/lib/auth/server-auth';

function getStripe() {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2025-10-29.clover',
  });
}

export async function POST(request: NextRequest) {
  try {
    // Verify authentication
    const cookieStore = await cookies();
    const supabaseAuth = createServerClient(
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

    const authUserId = await getVerifiedUserId(supabaseAuth);

    if (!authUserId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Initialize Supabase admin client
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );

    // Parse request body
    const body = await request.json();
    const { userId } = body;

    if (!userId) {
      return NextResponse.json(
        { error: 'Missing required field: userId' },
        { status: 400 }
      );
    }

    // Verify the authenticated user matches the userId
    if (authUserId !== userId) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // Get profile with Stripe account ID
    const { data: workerProfile, error: workerError } = await supabaseAdmin
      .from('profiles')
      .select('id, stripe_account_id, stripe_verified')
      .eq('id', userId)
      .single();

    if (workerError || !workerProfile) {
      return NextResponse.json(
        { error: 'Profile not found' },
        { status: 404 }
      );
    }

    // If no Stripe account exists yet
    if (!workerProfile.stripe_account_id) {
      return NextResponse.json({
        success: true,
        hasAccount: false,
        isComplete: false,
        chargesEnabled: false,
        payoutsEnabled: false,
        message: 'No Stripe Connect account found'
      }, { status: 200 });
    }

    // Initialize Stripe
    const stripe = getStripe();

    // Retrieve account status from Stripe
    const account = await stripe.accounts.retrieve(workerProfile.stripe_account_id);

    // Check if account setup is complete
    const isComplete = account.details_submitted === true;
    const chargesEnabled = account.charges_enabled === true;
    const payoutsEnabled = account.payouts_enabled === true;

    // Update the stripe_verified status in the database if it has changed
    if (isComplete && !workerProfile.stripe_verified) {
      await supabaseAdmin
        .from('profiles')
        .update({ stripe_verified: true })
        .eq('id', userId);
    } else if (!isComplete && workerProfile.stripe_verified) {
      await supabaseAdmin
        .from('profiles')
        .update({ stripe_verified: false })
        .eq('id', userId);
    }

    return NextResponse.json({
      success: true,
      hasAccount: true,
      accountId: workerProfile.stripe_account_id,
      isComplete: isComplete,
      chargesEnabled: chargesEnabled,
      payoutsEnabled: payoutsEnabled,
      requirements: {
        currentlyDue: account.requirements?.currently_due || [],
        eventuallyDue: account.requirements?.eventually_due || [],
        pastDue: account.requirements?.past_due || [],
      },
      message: isComplete
        ? 'Stripe Connect account is fully set up'
        : 'Stripe Connect account setup is incomplete'
    }, { status: 200 });

  } catch (error: any) {
    console.error('Error checking Stripe Connect account status:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
