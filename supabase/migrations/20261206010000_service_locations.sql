-- Service location + on-site contact (v0.13.126).
-- Run in the Supabase SQL Editor BEFORE pushing the v0.13.126 code: the app's jobs
-- select list reads jobs.service_location and 400s without it.
-- Additive, idempotent, no backfill: NULL / empty means "use the client's own address",
-- exactly today's behaviour.
--
-- DOWN (manual rollback):
--   alter table public.invoices drop column if exists show_service_address;
--   alter table public.jobs drop column if exists service_location;
--   alter table public.clients drop column if exists service_locations;
--
-- Shape (both columns), all keys optional text:
--   { label, street, unit, city, province, postal_code, contact_name, contact_phone }
-- clients.service_locations = jsonb ARRAY of those, each with an `id` (uuid string),
--   the client's saved places (e.g. "Mom's house", "Rental unit 4").
-- jobs.service_location = one object, a SNAPSHOT copied at booking (so editing or
--   deleting a saved location later never rewrites past or booked jobs).
-- Row-scoped RLS already covers new columns; no policy change needed.

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS service_locations jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS service_location jsonb;

-- Per-invoice switch: print the job's service address on the invoice/receipt (PDF + web).
-- OFF by default; Sandra flips it on the invoice page before sending.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS show_service_address boolean NOT NULL DEFAULT false;

-- Verify (expect 3 rows):
--   select table_name, column_name from information_schema.columns
--   where table_schema='public' and column_name in ('service_locations','service_location','show_service_address');
