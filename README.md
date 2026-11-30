# Corkscrew: Stripe webhooks and sign-in, a code sample

By Joseph Samonte

## What this is

Corkscrew is a live two-sided marketplace for event staffing, available on the App Store. Hosts book workers for events, and Corkscrew takes real card payments through Stripe and pays workers out through Stripe Connect.

This repository is a curated excerpt of Corkscrew's code, shared for reading. It is not a runnable app: there is no `package.json`, and modules that were left out are marked with a comment where the code imports them. Apart from those comments and a few punctuation changes, this is the code that runs in production.

Corkscrew is built with Next.js (App Router) and TypeScript, Supabase for the database and sign-in, and Stripe Connect for payments.

## What's included, what's left out, and why

**Included**

- Stripe webhook handling: [`app/api/webhooks/stripe/route.ts`](app/api/webhooks/stripe/route.ts)
- Capturing a held payment when a worker confirms: [`app/api/bookings/[id]/confirm/route.ts`](app/api/bookings/%5Bid%5D/confirm/route.ts)
- Checking a worker's Stripe Connect account: [`app/api/stripe/connect/status/route.ts`](app/api/stripe/connect/status/route.ts)
- Sign-in, sign-out and route protection: [`middleware.ts`](middleware.ts), [`app/api/auth/`](app/api/auth/), [`lib/auth/`](lib/auth/), [`lib/supabase/`](lib/supabase/)
- A trimmed database schema: [`supabase/schema.sql`](supabase/schema.sql)
- Fake sample data: [`sample-data/`](sample-data/)

**Left out**

- Client data and secrets. [`.env.example`](.env.example) lists the variable names only. Every name, email, phone number, address and Stripe ID in [`sample-data/`](sample-data/) is made up.
- Business logic unrelated to payments and sign-in: messaging, ratings, scheduling, and the email and SMS templates.
- The route that creates a booking. It is outside the scope of this sample.

## How a payment event travels through the app

1. When a host books a worker, Corkscrew places a hold on the host's card (Stripe "manual capture"). The money is not taken yet.
2. The worker confirms the booking. The server verifies who is signed in ([lines 37-60](app/api/bookings/%5Bid%5D/confirm/route.ts#L37-L60)) and that this worker owns the booking ([lines 73-76](app/api/bookings/%5Bid%5D/confirm/route.ts#L73-L76)). It checks the booking is still waiting for confirmation and the deadline has not passed ([lines 78-86](app/api/bookings/%5Bid%5D/confirm/route.ts#L78-L86)), and that the card hold is still valid ([lines 88-106](app/api/bookings/%5Bid%5D/confirm/route.ts#L88-L106)). Then it captures the payment ([lines 116-117](app/api/bookings/%5Bid%5D/confirm/route.ts#L116-L117)) and marks the booking confirmed and paid ([lines 119-129](app/api/bookings/%5Bid%5D/confirm/route.ts#L119-L129)).
3. Stripe sends a `payment_intent.succeeded` event to Corkscrew's webhook.
4. The webhook reads the raw request body and the `stripe-signature` header ([lines 21-31](app/api/webhooks/stripe/route.ts#L21-L31)), then verifies the signature with the webhook secret ([lines 33-48](app/api/webhooks/stripe/route.ts#L33-L48)). A request that is unsigned or has been tampered with gets a 400 response and goes no further.
5. The verified event is routed by its type ([lines 52-72](app/api/webhooks/stripe/route.ts#L52-L72)).
6. The success handler ([lines 110-180](app/api/webhooks/stripe/route.ts#L110-L180)) finds the booking by its PaymentIntent id. If the booking is already paid, it stops there ([lines 147-151](app/api/webhooks/stripe/route.ts#L147-L151)). Otherwise it marks the booking paid with an update that only applies if the booking is not already paid ([lines 153-174](app/api/webhooks/stripe/route.ts#L153-L174)), and emails the host only when that update changed the booking ([lines 176-179](app/api/webhooks/stripe/route.ts#L176-L179)).
7. The webhook replies 200 once the event is handled, so Stripe stops resending it ([lines 74-75](app/api/webhooks/stripe/route.ts#L74-L75)). If a database step fails, it replies 500 instead, so Stripe retries the event later ([lines 77-85](app/api/webhooks/stripe/route.ts#L77-L85)). An event for a booking that does not exist is logged and acknowledged, not retried ([lines 88-104](app/api/webhooks/stripe/route.ts#L88-L104)).

Duplicates are detected from the booking's current state in the database, not by storing event IDs. Because the update itself is conditional, two copies of the same event arriving at the same moment cannot both mark the booking paid or both send the email.

## Three scenarios

**A payment succeeds.** This is the path above. Usually the confirm route has already marked the booking paid by the time the event arrives, so the webhook's duplicate check ends it. The webhook acts as a backstop. Code: [success handler](app/api/webhooks/stripe/route.ts#L110-L180). Sample event: [`01-payment-succeeded.json`](sample-data/stripe-events/01-payment-succeeded.json).

**A payment fails.** The card hold is declined. The failure handler keeps the booking unpaid (`pending`) ([lines 186-228](app/api/webhooks/stripe/route.ts#L186-L228)). Stripe does not guarantee the order events arrive in, so a late failure event never moves a paid booking back to unpaid ([lines 202-206](app/api/webhooks/stripe/route.ts#L202-L206)). If the worker later tries to confirm, the confirm route sees the payment never went through and cancels the booking ([lines 88-106](app/api/bookings/%5Bid%5D/confirm/route.ts#L88-L106)). Sample event: [`02-payment-failed.json`](sample-data/stripe-events/02-payment-failed.json).

**Stripe sends the same event twice.** Stripe retries deliveries, so the same event can arrive more than once. [`03-payment-succeeded-duplicate.json`](sample-data/stripe-events/03-payment-succeeded-duplicate.json) is identical to file 1. The second delivery finds the booking already paid and changes nothing ([lines 147-151](app/api/webhooks/stripe/route.ts#L147-L151), [lines 171-174](app/api/webhooks/stripe/route.ts#L171-L174)).

Two more events the webhook handles:

- `payment_intent.canceled`: the hold was released, so the booking stays unpaid, and a paid booking is never changed ([lines 234-276](app/api/webhooks/stripe/route.ts#L234-L276)). Sample event: [`04-payment-canceled.json`](sample-data/stripe-events/04-payment-canceled.json).
- `account.updated`: a worker finishes Stripe payout setup, Corkscrew marks them verified, and they become bookable ([lines 282-318](app/api/webhooks/stripe/route.ts#L282-L318)). Sample event: [`05-account-updated.json`](sample-data/stripe-events/05-account-updated.json).

The bookings, gig and users these events refer to are in [`sample-data/seed.json`](sample-data/seed.json). The numbers: a worker at $40/hour for a 4-hour party is $160.00, plus a 10% host fee, for $176.00 charged. The worker is paid $147.20 after an 8% platform fee.

## How sign-in works

**For the user:** a person signs up, confirms their email address, and signs in with their email and password. Workers must be approved before they can sign in. Suspended or inactive accounts are refused.

**In the code:**

- **The login route** checks the email and password with Supabase Auth ([lines 24-43](app/api/auth/login/route.ts#L24-L43)), applies the account status rules above ([lines 61-89](app/api/auth/login/route.ts#L61-L89)), and returns the session ([lines 91-101](app/api/auth/login/route.ts#L91-L101)).
- **Sessions** are stored in cookies through Supabase's `@supabase/ssr` package. The server never trusts what the cookie says on its own. Every check goes through two helpers in [`lib/auth/server-auth.ts`](lib/auth/server-auth.ts): one verifies the session token's signature and returns the user id ([lines 8-22](lib/auth/server-auth.ts#L8-L22)), and one asks Supabase Auth for the current user where the email matters, as in the admin check ([lines 24-38](lib/auth/server-auth.ts#L24-L38)).
- **[`middleware.ts`](middleware.ts)** lets public pages through ([lines 8-18](middleware.ts#L8-L18)), verifies the session, and sends signed-out visitors from the host, worker and admin areas to the login page ([lines 41-50](middleware.ts#L41-L50)).
- **Each protected API route verifies the session itself**, and checks that the user is allowed to act on the record. The confirm route requires the signed-in worker to own the booking ([lines 73-76](app/api/bookings/%5Bid%5D/confirm/route.ts#L73-L76)). The Connect status route requires a verified user and that the account belongs to them ([lines 31-35](app/api/stripe/connect/status/route.ts#L31-L35), [lines 54-57](app/api/stripe/connect/status/route.ts#L54-L57)), then syncs the worker's payout status from Stripe ([lines 88-107](app/api/stripe/connect/status/route.ts#L88-L107)).
- **Admin access** is granted only to the email address in the `ADMIN_EMAIL` environment variable, checked against the user returned by Supabase Auth ([lines 13-39](lib/auth/admin-auth.ts#L13-L39), [lines 72-89](lib/auth/admin-auth.ts#L72-L89)).
- **[`/api/auth/me`](app/api/auth/me/route.ts)** verifies the session and returns the signed-in user's profile ([lines 31-47](app/api/auth/me/route.ts#L31-L47)). **[Logout](app/api/auth/logout/route.ts)** ends the session ([lines 30-31](app/api/auth/logout/route.ts#L30-L31)).

## A note on Stripe products

Corkscrew uses Stripe Connect, which handles marketplace payments and payouts to workers. Subscription apps use Stripe Billing instead. Both rely on the same pattern shown here: verify every webhook, handle repeated events safely, and treat the server as the source of truth for who has access to what.

## Reuse

This code is shared as a sample for reading. It is not licensed for reuse.
