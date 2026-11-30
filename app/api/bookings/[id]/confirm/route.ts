import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import Stripe from 'stripe';
import { sendSMS } from '@/lib/sms/twilio'; // Omitted from this sample: Twilio SMS helper.
import { sendEmailSafely } from '@/lib/email/maileroo'; // Omitted from this sample: Maileroo transactional email helper.
import { workerConfirmedHostEmail, workerConfirmedWorkerEmail } from '@/lib/email/templates'; // Omitted from this sample: HTML email templates.
import { TIMEZONE } from '@/lib/timezone'; // Omitted from this sample: app timezone constant (America/Chicago).
import { recalculateResponseTime } from '@/lib/responseTime'; // Omitted from this sample: worker response-time stats.
import { createNotification } from '@/lib/notifications'; // Omitted from this sample: in-app notifications.
import { sendAdminNotification } from '@/lib/email/adminNotifications'; // Omitted from this sample: internal admin alert emails.
import { getVerifiedUserId } from '@/lib/auth/server-auth';

function getStripe() {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2025-10-29.clover',
  });
}

function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const stripe = getStripe();
    const { id: bookingId } = await context.params;

    // Verify authentication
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
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options);
            });
          },
        },
      }
    );

    const authUserId = await getVerifiedUserId(supabase);

    if (!authUserId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Fetch booking
    const { data: booking, error: bookingError } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .single();

    if (bookingError || !booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    // Verify worker owns this booking
    if (booking.worker_id !== authUserId) {
      return NextResponse.json({ error: 'Not authorized to confirm this booking' }, { status: 403 });
    }

    // Validate confirmation status
    if (booking.confirmation_status !== 'pending_confirmation') {
      return NextResponse.json({ error: `Booking cannot be confirmed (status: ${booking.confirmation_status})` }, { status: 400 });
    }

    // Check deadline
    if (booking.confirmation_deadline && new Date(booking.confirmation_deadline) < new Date()) {
      return NextResponse.json({ error: 'Confirmation deadline has passed' }, { status: 400 });
    }

    // Verify PaymentIntent status before attempting capture
    const paymentIntent = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);

    if (paymentIntent.status === 'requires_payment_method' || paymentIntent.status === 'canceled') {
      // Payment was never successfully authorized - cancel booking
      await supabaseAdmin
        .from('bookings')
        .update({
          booking_status: 'cancelled',
          confirmation_status: 'expired',
          updated_at: new Date().toISOString(),
        })
        .eq('id', bookingId);

      return NextResponse.json(
        { error: 'This booking has a payment issue. The host needs to rebook.' },
        { status: 400 }
      );
    }

    if (paymentIntent.status !== 'requires_capture') {
      console.error(`[confirm] Unexpected PaymentIntent status: ${paymentIntent.status} for booking ${bookingId}`);
      return NextResponse.json(
        { error: `Cannot capture payment - unexpected status: ${paymentIntent.status}` },
        { status: 400 }
      );
    }

    // Capture Stripe payment
    await stripe.paymentIntents.capture(booking.stripe_payment_intent_id);

    // Update booking
    const now = new Date().toISOString();
    const { error: updateError } = await supabaseAdmin
      .from('bookings')
      .update({
        booking_status: 'confirmed',
        confirmation_status: 'confirmed',
        confirmed_at: now,
        payment_status: 'paid',
      })
      .eq('id', bookingId);

    if (updateError) {
      console.error('Error updating booking:', updateError);
      return NextResponse.json({ error: 'Failed to update booking' }, { status: 500 });
    }

    // Fetch related data for notifications
    const { data: gig } = await supabaseAdmin
      .from('gigs')
      .select('id, event_title, event_start, event_end, venue_name, city')
      .eq('id', booking.gig_id)
      .single();

    const { data: workerProfile } = await supabaseAdmin
      .from('profiles')
      .select('id, first_name, last_name, email, phone_number')
      .eq('id', booking.worker_id)
      .single();

    const { data: hostProfile } = await supabaseAdmin
      .from('profiles')
      .select('id, first_name, last_name, email, phone_number, sms_consent')
      .eq('id', booking.host_id)
      .single();

    if (gig && workerProfile && hostProfile) {
      const workerName = `${workerProfile.first_name || ''} ${workerProfile.last_name || ''}`.trim();
      const hostName = `${hostProfile.first_name || ''} ${hostProfile.last_name || ''}`.trim();
      const gigLocation = [gig.venue_name, gig.city].filter(Boolean).join(', ');
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://corkscrewdfw.com';
      const startTimeStr = new Date(gig.event_start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
      const endTimeStr = new Date(gig.event_end).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });

      const eventDate = new Date(gig.event_start);
      const formattedDate = eventDate.toLocaleDateString('en-US', {
        timeZone: TIMEZONE,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });

      // In-app notification to host
      createNotification({
        userId: booking.host_id,
        type: 'booking_confirmed',
        title: 'Booking Confirmed',
        message: `${workerName} confirmed your booking for ${gig.event_title}`,
        actionUrl: `/host/dashboard/events/${gig.id}`,
        relatedBookingId: bookingId,
        relatedGigId: gig.id,
        relatedUserId: booking.worker_id,
      }).catch(() => {});

      // SMS to host
      if (hostProfile.phone_number && hostProfile.sms_consent === true) {
        sendSMS(
          hostProfile.phone_number,
          `Corkscrew: ${workerName} confirmed your booking for "${gig.event_title}" on ${formattedDate}. Payment captured.`
        ).catch(() => {});
      }

      // Email to host
      sendEmailSafely({
        to: hostProfile.email,
        subject: `Booking Confirmed - ${gig.event_title}`,
        html: workerConfirmedHostEmail({
          hostName,
          workerName,
          eventName: gig.event_title,
          eventDate: formattedDate,
          eventTime: `${startTimeStr} - ${endTimeStr}`,
          eventLocation: gigLocation,
          totalCost: booking.total_payment,
          dashboardUrl: `${appUrl}/host/dashboard`,
        }),
      }).catch(() => {});

      // Email to worker
      sendEmailSafely({
        to: workerProfile.email,
        subject: `Booking Confirmed - ${gig.event_title}`,
        html: workerConfirmedWorkerEmail({
          workerName,
          eventName: gig.event_title,
          eventDate: formattedDate,
          eventTime: `${startTimeStr} - ${endTimeStr}`,
          eventLocation: gigLocation,
          workerPayout: booking.worker_payout_cents,
          dashboardUrl: `${appUrl}/worker/dashboard`,
        }),
      }).catch(() => {});

      // Admin notification (fire-and-forget)
      sendAdminNotification({
        subject: `[Corkscrew] Booking Confirmed: ${workerName} for ${gig.event_title}`,
        html: `
          <h2>Worker Confirmed Booking</h2>
          <ul>
            <li><strong>Worker:</strong> ${workerName}</li>
            <li><strong>Event:</strong> ${gig.event_title}</li>
            <li><strong>Date/Time:</strong> ${formattedDate}, ${startTimeStr} - ${endTimeStr}</li>
            <li><strong>Payment Captured:</strong> $${(booking.total_payment / 100).toFixed(2)}</li>
          </ul>
        `,
      });
    }

    // Recalculate average response time (non-blocking)
    recalculateResponseTime(supabaseAdmin, authUserId).catch(() => {});

    return NextResponse.json({ success: true });

  } catch (error: any) {
    console.error('Booking confirmation error:', error);
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 });
  }
}
