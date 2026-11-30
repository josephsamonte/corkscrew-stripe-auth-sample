// app/api/webhooks/stripe/route.ts
// Stripe webhook handler for payment events

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import { sendEmailSafely } from "@/lib/email/maileroo"; // Omitted from this sample: Maileroo transactional email helper.
import { TIMEZONE } from "@/lib/timezone"; // Omitted from this sample: app timezone constant (America/Chicago).

export async function POST(request: NextRequest) {
  // Initialize Stripe with secret key
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

  // Initialize Supabase client with service role (for admin operations)
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  try {
    // 1. Get raw body and signature header for webhook verification
    const body = await request.text();
    const signature = request.headers.get("stripe-signature");

    if (!signature) {
      console.error("Missing stripe-signature header");
      return NextResponse.json(
        { error: "Missing signature" },
        { status: 400 }
      );
    }

    // 2. Verify webhook signature to ensure request is from Stripe
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        body,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch (err) {
      const error = err as Error;
      console.error("Webhook signature verification failed:", error.message);
      return NextResponse.json(
        { error: "Invalid signature" },
        { status: 400 }
      );
    }

    console.log(`Received verified webhook: ${event.type} (${event.id})`);

    // 3. Handle different event types
    switch (event.type) {
      case "payment_intent.succeeded":
        await handlePaymentSuccess(event.data.object as Stripe.PaymentIntent, supabase);
        break;

      case "payment_intent.payment_failed":
        await handlePaymentFailure(event.data.object as Stripe.PaymentIntent, supabase);
        break;

      case "payment_intent.canceled":
        await handlePaymentCanceled(event.data.object as Stripe.PaymentIntent, supabase);
        break;

      case "account.updated":
        await handleAccountUpdated(event.data.object as Stripe.Account, supabase);
        break;

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    // 4. Return 200 to acknowledge receipt (handled, ignored, or unknown event types)
    return NextResponse.json({ received: true }, { status: 200 });

  } catch (error) {
    console.error("Webhook handler error:", error);

    // Return 500 so Stripe retries the event (e.g. during a short database outage)
    return NextResponse.json(
      { error: "Webhook handler failed" },
      { status: 500 }
    );
  }
}

// PostgREST error code returned by .single() when zero rows match
const NOT_FOUND_CODE = "PGRST116";

// Throws on real database errors so the outer catch returns 500 and Stripe retries.
// Returns true when the row simply does not exist (expected, e.g. hours-adjustment
// PaymentIntents stored in additional_stripe_payment_intent_id).
function isNotFound(fetchError: any, row: unknown, context: string): boolean {
  if (fetchError && fetchError.code !== NOT_FOUND_CODE) {
    console.error(`Database error while fetching ${context}:`, fetchError);
    throw new Error(`Database error while fetching ${context}`);
  }
  if (fetchError || !row) {
    console.log(`${context} not found - nothing to do`);
    return true;
  }
  return false;
}

// ============================================================================
// PAYMENT SUCCESS HANDLER
// ============================================================================

async function handlePaymentSuccess(
  paymentIntent: Stripe.PaymentIntent,
  supabase: any
) {
  console.log(`Processing payment success for ${paymentIntent.id}`);

  // Find the booking by payment intent ID
  const { data: booking, error: fetchError } = await supabase
    .from("bookings")
    .select(`
      id,
      booking_status,
      worker_id,
      host_id,
      gig_id,
      payment_status,
      stripe_payment_intent_id,
      gigs (
        id,
        event_title,
        event_start,
        event_end,
        venue_name,
        street_address,
        city,
        state,
        hourly_rate,
        host_id
      )
    `)
    .eq("stripe_payment_intent_id", paymentIntent.id)
    .single();

  if (isNotFound(fetchError, booking, `Booking for payment intent ${paymentIntent.id}`)) {
    return;
  }

  // IDEMPOTENCY CHECK (fast path): If already marked as paid, skip
  if (booking.payment_status === "paid") {
    console.log(`Booking ${booking.id} already marked as paid (idempotent)`);
    return;
  }

  // Update booking to paid status. The .neq() makes this conditional, so only
  // one of two concurrent deliveries can update the row and send the email.
  const now = new Date().toISOString();
  const { data: updatedRows, error: updateError } = await supabase
    .from("bookings")
    .update({
      payment_status: "paid",
      updated_at: now,
    })
    .eq("id", booking.id)
    .neq("payment_status", "paid")
    .select("id");

  if (updateError) {
    console.error(`Failed to update booking ${booking.id}:`, updateError);
    throw new Error(`Failed to update booking ${booking.id}`);
  }

  if (!updatedRows || updatedRows.length === 0) {
    console.log(`Booking ${booking.id} already marked as paid (idempotent)`);
    return;
  }

  console.log(`Booking ${booking.id} marked as paid`);

  // Send confirmation emails (only when this delivery performed the update)
  await sendPaymentConfirmationEmails(booking, paymentIntent, supabase);
}

// ============================================================================
// PAYMENT FAILURE HANDLER
// ============================================================================

async function handlePaymentFailure(
  paymentIntent: Stripe.PaymentIntent,
  supabase: any
) {
  console.log(`Processing payment failure for ${paymentIntent.id}`);

  const { data: booking, error: fetchError } = await supabase
    .from("bookings")
    .select("id, payment_status")
    .eq("stripe_payment_intent_id", paymentIntent.id)
    .single();

  if (isNotFound(fetchError, booking, `Booking for failed payment ${paymentIntent.id}`)) {
    return;
  }

  // Never downgrade a paid booking (events can arrive out of order)
  if (booking.payment_status === "paid") {
    console.log(`Booking ${booking.id} already paid - payment_failed event ignored`);
    return;
  }

  const { data: updatedRows, error: updateError } = await supabase
    .from("bookings")
    .update({
      payment_status: "pending",
    })
    .eq("id", booking.id)
    .neq("payment_status", "paid")
    .select("id");

  if (updateError) {
    console.error(`Failed to update booking ${booking.id} status:`, updateError);
    throw new Error(`Failed to update booking ${booking.id} status`);
  }

  if (!updatedRows || updatedRows.length === 0) {
    console.log(`Booking ${booking.id} already paid - payment_failed event ignored`);
    return;
  }

  console.log(`Booking ${booking.id} payment failed - status kept as pending`);
}

// ============================================================================
// PAYMENT CANCELED HANDLER
// ============================================================================

async function handlePaymentCanceled(
  paymentIntent: Stripe.PaymentIntent,
  supabase: any
) {
  console.log(`Processing payment cancellation for ${paymentIntent.id}`);

  const { data: booking, error: fetchError } = await supabase
    .from("bookings")
    .select("id, payment_status")
    .eq("stripe_payment_intent_id", paymentIntent.id)
    .single();

  if (isNotFound(fetchError, booking, `Booking for canceled payment ${paymentIntent.id}`)) {
    return;
  }

  // Never downgrade a paid booking (events can arrive out of order)
  if (booking.payment_status === "paid") {
    console.log(`Booking ${booking.id} already paid - payment_intent.canceled event ignored`);
    return;
  }

  const { data: updatedRows, error: updateError } = await supabase
    .from("bookings")
    .update({
      payment_status: "pending",
    })
    .eq("id", booking.id)
    .neq("payment_status", "paid")
    .select("id");

  if (updateError) {
    console.error(`Failed to update booking ${booking.id} status:`, updateError);
    throw new Error(`Failed to update booking ${booking.id} status`);
  }

  if (!updatedRows || updatedRows.length === 0) {
    console.log(`Booking ${booking.id} already paid - payment_intent.canceled event ignored`);
    return;
  }

  console.log(`Booking ${booking.id} payment canceled - reset to pending`);
}

// ============================================================================
// ACCOUNT UPDATED HANDLER (Stripe Connect)
// ============================================================================

async function handleAccountUpdated(
  account: Stripe.Account,
  supabase: any
) {
  console.log(`Processing account.updated for ${account.id}`);

  const isVerified = !!(account.details_submitted && account.payouts_enabled);

  const { data: profile, error: fetchError } = await supabase
    .from("profiles")
    .select("id, stripe_verified")
    .eq("stripe_account_id", account.id)
    .single();

  if (isNotFound(fetchError, profile, `Profile for Stripe account ${account.id}`)) {
    return;
  }

  if (profile.stripe_verified === isVerified) {
    console.log(`Profile ${profile.id} stripe_verified already ${isVerified} (idempotent)`);
    return;
  }

  const { error: updateError } = await supabase
    .from("profiles")
    .update({
      stripe_verified: isVerified,
    })
    .eq("id", profile.id);

  if (updateError) {
    console.error(`Failed to update profile ${profile.id}:`, updateError);
    throw new Error(`Failed to update profile ${profile.id}`);
  }

  console.log(`Profile ${profile.id} stripe_verified set to ${isVerified}`);
}

// ============================================================================
// EMAIL NOTIFICATION HELPERS
// ============================================================================

async function sendPaymentConfirmationEmails(
  booking: any,
  paymentIntent: Stripe.PaymentIntent,
  supabase: any
) {
  try {
    const gig = Array.isArray(booking.gigs) ? booking.gigs[0] : booking.gigs;
    if (!gig) {
      console.error("Gig not found for booking");
      return;
    }

    // bookings.host_id and worker_id both reference profiles.id directly
    const [{ data: hostProfile }, { data: workerProfile }] = await Promise.all([
      supabase
        .from("profiles")
        .select("first_name, last_name, email")
        .eq("id", booking.host_id)
        .single(),
      supabase
        .from("profiles")
        .select("first_name, last_name, email")
        .eq("id", booking.worker_id)
        .single(),
    ]);

    if (!hostProfile || !workerProfile) {
      console.error("Failed to fetch profiles for email");
      return;
    }

    // Format event details
    const eventDate = new Date(gig.event_start).toLocaleDateString("en-US", {
      timeZone: TIMEZONE,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    const startTime = new Date(gig.event_start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
    const endTime = new Date(gig.event_end).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
    const eventTime = `${startTime} - ${endTime}`;

    const eventLocation = gig.venue_name
      ? `${gig.venue_name}, ${gig.city}, ${gig.state}`
      : `${gig.street_address}, ${gig.city}, ${gig.state}`;

    const totalCost = paymentIntent.amount; // in cents

    const hostDashboardUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://corkscrewdfw.com"}/host/dashboard`;

    // Send payment confirmation email to host
    const emailHtml = paymentConfirmationEmailTemplate({
      hostName: `${hostProfile.first_name} ${hostProfile.last_name}`.trim(),
      workerName: `${workerProfile.first_name} ${workerProfile.last_name}`.trim(),
      eventName: gig.event_title,
      eventDate,
      eventTime,
      eventLocation,
      totalCost,
      dashboardUrl: hostDashboardUrl,
    });

    await sendEmailSafely({
      to: hostProfile.email,
      subject: `Payment Confirmed - ${gig.event_title}`,
      html: emailHtml,
    });

    console.log(`Payment confirmation email sent for booking ${booking.id}`);
  } catch (error) {
    console.error("Failed to send confirmation emails:", error);
  }
}

// ============================================================================
// EMAIL TEMPLATE FOR PAYMENT CONFIRMATION
// ============================================================================

interface PaymentConfirmationData {
  hostName: string;
  workerName: string;
  eventName: string;
  eventDate: string;
  eventTime: string;
  eventLocation: string;
  totalCost: number; // in cents
  dashboardUrl: string;
}

function paymentConfirmationEmailTemplate(data: PaymentConfirmationData): string {
  const {
    hostName,
    workerName,
    eventName,
    eventDate,
    eventTime,
    eventLocation,
    totalCost,
    dashboardUrl,
  } = data;

  const costFormatted = `$${(totalCost / 100).toFixed(2)}`;

  const content = `
    <div class="content">
      <h2 style="color: #10b981;">Payment Confirmed!</h2>
      <p>Hi ${hostName},</p>
      <p><strong>Your payment has been successfully processed.</strong></p>

      <div class="details-box" style="background-color: #f0fdf4; border-left-color: #10b981;">
        <h3 style="color: #10b981;">Payment Details</h3>
        <ul>
          <li><strong>Event:</strong> ${eventName}</li>
          <li><strong>Date:</strong> ${eventDate}</li>
          <li><strong>Time:</strong> ${eventTime}</li>
          <li><strong>Location:</strong> ${eventLocation}</li>
          <li><strong>Bartender:</strong> ${workerName}</li>
          <li><strong>Amount Paid:</strong> ${costFormatted}</li>
        </ul>
      </div>

      <p>Your booking is now confirmed and payment secured. ${workerName} is all set for your event!</p>

      <p style="text-align: center;">
        <a href="${dashboardUrl}" class="button">View Booking</a>
      </p>

      <div class="divider"></div>

      <p><strong>What's Next?</strong></p>
      <ul>
        <li>You'll receive a reminder 24 hours before your event</li>
        <li>${workerName} will check in when they arrive</li>
        <li>You'll be asked to rate your experience after the event</li>
      </ul>

      <p>If you have any questions, please contact us through your dashboard.</p>

      <p>Thank you for using Corkscrew!</p>
    </div>
  `;

  return emailLayout(content);
}

// Email layout wrapper (from templates.ts)
function emailLayout(content: string): string {
  const LOGO_BASE64 = 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBzdGFuZGFsb25lPSJubyI/Pgo8IURPQ1RZUEUgc3ZnIFBVQkxJQyAiLS8vVzNDLy9EVEQgU1ZHIDIwMDEwOTA0Ly9FTiIKICJodHRwOi8vd3d3LnczLm9yZy9UUi8yMDAxL1JFQy1TVkctMjAwMTA5MDQvRFREL3N2ZzEwLmR0ZCI+CjxzdmcgdmVyc2lvbj0iMS4wIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciCiB3aWR0aD0iMTAyNC4wMDAwMDBwdCIgaGVpZ2h0PSIxMDI0LjAwMDAwMHB0IiB2aWV3Qm94PSIwIDAgMTAyNC4wMDAwMDAgMTAyNC4wMDAwMDAiCiBwcmVzZXJ2ZUFzcGVjdFJhdGlvPSJ4TWlkWU1pZCBtZWV0Ij4KCjwhLS0gUm91bmRlZCBzcXVhcmUgYmFja2dyb3VuZCAtLT4KPHJlY3QgeD0iMCIgeT0iMCIgd2lkdGg9IjEwMjQiIGhlaWdodD0iMTAyNCIgcng9IjE4MCIgcnk9IjE4MCIgZmlsbD0iIzUyMjU0YSIvPgoKPCEtLSBJY29uIGN1dG91dCAod2hpdGUvdHJhbnNwYXJlbnQpIC0tPgo8ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLjAwMDAwMCwxMDI0LjAwMDAwMCkgc2NhbGUoMC4xMDAwMDAsLTAuMTAwMDAwKSIKZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSJub25lIj4KPHBhdGggZD0iTTQ4MjAgNzk1MSBjLTQ4IC0xMCAtNzIgLTI1IC0xMDcgLTY0IC0yNyAtMzEgLTMxIC00NSAtNDIgLTE0MSAtMTUKLTEyOSAtNDAgLTIxNiAtODIgLTI3OSAtODYgLTEzMCAtMzE2IC0yMTcgLTU3MyAtMjE3IC0xMTIgMCAtMTU2IDYgLTQ3NiA1NgotMTQ2IDIzIC0yMDggMjggLTM3NSAyOCAtMTgwIDEgLTIwOSAtMSAtMjk1IC0yMyAtMTMwIC0zMyAtMjE1IC03MCAtMzE4IC0xMzcKLTIwNSAtMTMzIC0zNTcgLTM0MSAtNDI3IC01ODIgLTQ3IC0xNjEgLTU0IC0yMzIgLTU3IC02NDcgLTMgLTM3MyAtMiAtMzkyIDE3Ci00MjkgNDMgLTg1IDg0IC05NCA0MjAgLTk1IDMxMyAtMSAzMDUgLTkgMzIxIDM2MCAxMCAyNDggMTEgMjU3IDM4IDMxMiA3MQoxNDUgMTg0IDE3MyA1ODEgMTQzIDM0MSAtMjUgNDQyIC0yOCA1OTEgLTE3IDMwMyAyMyA1MjAgOTMgNjk2IDIyMiA5MiA2OSAxNTcKMTUyIDIyOSAyOTcgNjggMTM2IDk0IDE2MiAxNjEgMTYyIDU1IDAgODcgLTM0IDE1MSAtMTYyIDk5IC0xOTcgMTk3IC0yOTYgMzkyCi0zOTMgMjY1IC0xMzIgNTgzIC0xNjIgMTEzNSAtMTA0IDMwOCAzMiA0MTIgMTkgNTA0IC02MiAzMCAtMjcgNTIgLTU4IDY4IC05NwoyMiAtNTQgMjMgLTcwIDIzIC0zMDcgMCAtMjQzIDEgLTI1MSAyMyAtMjgyIDEyIC0xNyA0MiAtNDEgNjUgLTUyIDQwIC0yMCA2MAotMjEgMjkwIC0yMSAyNjQgMCAyOTQgNSAzNDQgNTIgNDIgNDAgNDUgNzEgNDUgNDc3IDEgNDE3IC00IDQ2OSAtNTkgNjUxIC05NgozMjEgLTMzOCA1NzkgLTYzOCA2NzkgLTIzMiA3NyAtNDIyIDgwIC04NDEgMTYgLTQ1MiAtNzAgLTYxNCAtNjMgLTgyMCAzNgotMTczIDgyIC0yMzYgMTkwIC0yNTkgNDQyIC04IDg4IC0zMCAxMjkgLTg1IDE2MSAtMzMgMjAgLTUyIDIxIC0zMjAgMjMgLTE1NwoxIC0zMDEgLTIgLTMyMCAtNnoiLz4KPHBhdGggZD0iTTQ3OTAgNjAxOCBjLTE5IC0xMyAtNDMgLTM5IC01NCAtNTggLTIwIC0zNCAtMjAgLTQ5IC0yMSAtMTI3NyAwCi05MTIgLTMgLTEyNDUgLTExIC0xMjUzIC03IC03IC0yMSAtMTAgLTMzIC04IC0xMiAyIC0xODUgMTY0IC0zOTcgMzczIC0yMDcKMjA0IC0zODggMzc2IC00MDIgMzg0IC0zNyAyMCAtMTIwIDE5IC0xNjAgLTIgLTQ5IC0yNyAtMjg1IC0yNDggLTMwNCAtMjg3Ci0yNiAtNTIgLTI0IC0xNDUgNSAtMTkxIDI4IC00NiAxNTYyIC0xNTY2IDE2MDAgLTE1ODUgNDIgLTIyIDExOCAtMjggMTYzIC0xNAozMiAxMCAxODggMTYyIDgyMSA3OTMgNDYyIDQ2MSA3ODkgNzk1IDc5OSA4MTYgMjYgNTQgMjkgMTE1IDEwIDE2NiAtMTcgNDMKLTExNiAxNDMgLTI0OSAyNTAgLTc3IDYxIC0xNzEgNzUgLTI0NyAzNiAtMTQgLTggLTE5MiAtMTc5IC0zOTYgLTM4MiAtMjA0Ci0yMDMgLTM3OCAtMzY5IC0zODcgLTM2OSAtMTYgMCAtMTcgODkgLTE3IDEyNDggbDAgMTI0OCAtMjIgNDQgYy00NCA4NiAtNDAKODUgLTM3MiA4OCAtMjkwIDMgLTI5MiAzIC0zMjYgLTIweiIvPgo8L2c+Cjwvc3ZnPgo=';

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Corkscrew</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      line-height: 1.6;
      color: #333333;
      background-color: #f5f5f5;
    }
    .email-container {
      max-width: 600px;
      margin: 0 auto;
      background-color: #ffffff;
    }
    .header {
      background-color: #FAF9F6;
      color: #333333;
      padding: 30px 20px;
      text-align: center;
    }
    .header .logo-img {
      height: 80px;
      width: auto;
      margin-bottom: 10px;
    }
    .header h1 {
      margin: 0;
      font-size: 28px;
      font-weight: 700;
      color: #52254a;
    }
    .content {
      padding: 30px 20px;
    }
    .content h2 {
      color: #7c3aed;
      font-size: 24px;
      margin-top: 0;
      margin-bottom: 20px;
    }
    .content p {
      margin: 15px 0;
      font-size: 16px;
      line-height: 1.6;
    }
    .details-box {
      background-color: #f9f5ff;
      border-left: 4px solid #7c3aed;
      padding: 20px;
      margin: 25px 0;
      border-radius: 4px;
    }
    .details-box h3 {
      margin-top: 0;
      margin-bottom: 15px;
      color: #7c3aed;
      font-size: 18px;
    }
    .details-box ul {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .details-box li {
      padding: 8px 0;
      font-size: 15px;
    }
    .details-box li strong {
      color: #4b5563;
      display: inline-block;
      width: 120px;
    }
    .button {
      display: inline-block;
      background: linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%);
      color: white !important;
      padding: 14px 30px;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
      font-size: 16px;
      margin: 20px 0;
      text-align: center;
    }
    .button:hover {
      background: linear-gradient(135deg, #6d28d9 0%, #5b21b6 100%);
    }
    .footer {
      background-color: #f9fafb;
      padding: 25px 20px;
      text-align: center;
      border-top: 1px solid #e5e7eb;
    }
    .footer p {
      margin: 8px 0;
      font-size: 13px;
      color: #6b7280;
    }
    .footer a {
      color: #7c3aed;
      text-decoration: none;
    }
    .footer a:hover {
      text-decoration: underline;
    }
    .divider {
      height: 1px;
      background-color: #e5e7eb;
      margin: 25px 0;
    }
    @media only screen and (max-width: 600px) {
      .content {
        padding: 20px 15px;
      }
      .header {
        padding: 25px 15px;
      }
      .button {
        display: block;
        width: 100%;
        box-sizing: border-box;
      }
    }
  </style>
</head>
<body>
  <div class="email-container">
    <div class="header">
      <img src="${LOGO_BASE64}" alt="Corkscrew Logo" class="logo-img" />
      <h1>Corkscrew</h1>
    </div>
    ${content}
    <div class="footer">
      <p><strong>Corkscrew</strong> - Premium Event Staffing</p>
      <p>&copy; ${new Date().getFullYear()} Corkscrew. All rights reserved.</p>
      <p>
        <a href="https://corkscrewdfw.com">Visit our website</a> |
        <a href="https://corkscrewdfw.com/help">Help Center</a>
      </p>
    </div>
  </div>
</body>
</html>
  `.trim();
}
