-- Columns the Stripe webhook writes. They already exist in production; this keeps
-- a new database from accepting a payment it cannot record.
alter table public.subscriptions
  add column if not exists billing_country text,
  add column if not exists presentment_currency text,
  add column if not exists plan_code text,
  add column if not exists cancel_at_period_end boolean default false;
