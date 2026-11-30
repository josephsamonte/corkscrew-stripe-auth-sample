-- Trimmed schema for this sample.
--
-- Corkscrew uses Supabase (PostgreSQL) through the Supabase JS client, not an ORM.
-- This file lists only the tables and columns that the code in this sample reads
-- or writes. The production tables have many more columns.
--
-- Rebuilt from the TypeScript types that Supabase generates from the production
-- database. Column names, nullability and foreign keys match those types.
-- Exact SQL types (uuid, timestamptz, numeric) are inferred, and defaults, indexes
-- and row level security policies are not shown.

-- One row per user. id is the Supabase Auth user id.
create table profiles (
  id                 uuid primary key,
  email              text not null,
  first_name         text,
  last_name          text,
  phone_number       text not null,
  role               text not null,          -- 'host' or 'worker'
  status             text,                   -- e.g. 'pending', 'approved', 'suspended', 'inactive'
  profile_photo_url  text,
  sms_consent        boolean,
  stripe_account_id  text,                   -- workers: Stripe Connect Express account
  stripe_verified    boolean                 -- true once Connect onboarding is complete and payouts are enabled
);

-- An event a host creates.
create table gigs (
  id              uuid primary key,
  host_id         uuid not null references profiles (id),
  event_title     text not null,
  event_start     timestamptz not null,
  event_end       timestamptz not null,
  venue_name      text,
  street_address  text not null,
  city            text not null,
  state           text,
  hourly_rate     numeric not null
);

-- A host booking one worker for one gig. Money columns are in cents.
create table bookings (
  id                        uuid primary key,
  gig_id                    uuid not null references gigs (id),
  host_id                   uuid not null references profiles (id),
  worker_id                 uuid not null,  -- holds a profiles.id
  booking_status            text,           -- 'pending', 'confirmed', 'cancelled', ...
  payment_status            text,           -- 'pending' until the payment is captured, then 'paid'
  confirmation_status       text,           -- 'pending_confirmation', 'confirmed', 'expired', ...
  confirmation_deadline     timestamptz,
  confirmed_at              timestamptz,
  stripe_payment_intent_id  text,           -- links the booking to its Stripe PaymentIntent
  total_payment             integer,
  worker_payout_cents       integer,
  created_at                timestamptz,
  updated_at                timestamptz
);
