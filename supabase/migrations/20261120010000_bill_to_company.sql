-- Bill-To company + manual period invoice (Phase 1), v0.13.122.
-- Design: second-brain 03-projects/active/supermom/bill-to-design-2026-11-20.md
--
-- Run in the Supabase SQL Editor BEFORE pushing the v0.13.122 code: the app's
-- jobs/clients list selects read the new columns and 400 without them.
-- Idempotent (IF NOT EXISTS / DO blocks) and additive. No backfill: a NULL
-- bill_to_client_id means "bill the service client", exactly today's behaviour.
--
-- PRE-CHECK for the UNIQUE (job_id) below. Run this first; it MUST return 0 rows.
-- (0 duplicates in prod on 2026-11-20; re-check right before running.)
--   select job_id, count(*) from public.invoice_jobs group by job_id having count(*) > 1;
--
-- DOWN (manual rollback, in this order):
--   alter table public.invoice_jobs drop constraint if exists invoice_jobs_job_id_key;
--   drop trigger if exists trg_jobs_bill_to_same_tenant on public.jobs;
--   drop trigger if exists trg_job_templates_bill_to_same_tenant on public.job_templates;
--   drop function if exists public.enforce_bill_to_same_tenant();
--   drop index if exists public.jobs_bill_to_client_id_idx;
--   alter table public.invoices drop column if exists period_end, drop column if exists period_start, drop column if exists kind;
--   alter table public.job_templates drop column if exists bill_to_client_id;
--   alter table public.jobs drop column if exists bill_to_client_id;
--   alter table public.clients drop column if exists unit_number, drop column if exists company_name;
--
-- Grants: new columns on existing tables inherit the table-level grants and the
-- existing RLS policies (they are row-scoped, not column-scoped). Verify on the
-- live DB afterwards (supabase_schema.sql is stale), see the verify query at the end.

-- ---------------------------------------------------------------------------
-- clients: company flag + unit/apt
-- ---------------------------------------------------------------------------
-- company_name set = this client is a company; first_name then holds the contact person.
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS company_name text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS unit_number text;

-- ---------------------------------------------------------------------------
-- jobs / job_templates: optional Bill To (another client in the same business)
-- ON DELETE RESTRICT: a company client cannot be hard-deleted while jobs point at it.
-- ---------------------------------------------------------------------------
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS bill_to_client_id uuid REFERENCES public.clients(id) ON DELETE RESTRICT;
ALTER TABLE public.job_templates
  ADD COLUMN IF NOT EXISTS bill_to_client_id uuid REFERENCES public.clients(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS jobs_bill_to_client_id_idx
  ON public.jobs (bill_to_client_id) WHERE bill_to_client_id IS NOT NULL;

-- Same-tenant guard. RLS does not check FK targets, so without this a job could be
-- billed to a client of another business. Also rejects bill_to = client (store NULL).
-- SECURITY DEFINER so the lookup is not filtered by the caller's RLS; a client that
-- does not exist (or is not visible) is an error, never a silent pass.
CREATE OR REPLACE FUNCTION public.enforce_bill_to_same_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  bill_biz uuid;
BEGIN
  IF NEW.bill_to_client_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.bill_to_client_id = NEW.client_id THEN
    RAISE EXCEPTION 'bill_to_client_id must be NULL when it equals client_id';
  END IF;

  SELECT business_id INTO bill_biz FROM public.clients WHERE id = NEW.bill_to_client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bill_to_client_id % does not exist', NEW.bill_to_client_id;
  END IF;
  IF bill_biz IS DISTINCT FROM NEW.business_id THEN
    RAISE EXCEPTION 'bill_to_client_id belongs to a different business';
  END IF;

  RETURN NEW;
END;
$$;

-- Postgres has no CREATE TRIGGER IF NOT EXISTS: drop-then-create keeps this re-runnable.
DROP TRIGGER IF EXISTS trg_jobs_bill_to_same_tenant ON public.jobs;
CREATE TRIGGER trg_jobs_bill_to_same_tenant
  BEFORE INSERT OR UPDATE OF client_id, bill_to_client_id, business_id ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_bill_to_same_tenant();

DROP TRIGGER IF EXISTS trg_job_templates_bill_to_same_tenant ON public.job_templates;
CREATE TRIGGER trg_job_templates_bill_to_same_tenant
  BEFORE INSERT OR UPDATE OF client_id, bill_to_client_id, business_id ON public.job_templates
  FOR EACH ROW EXECUTE FUNCTION public.enforce_bill_to_same_tenant();

-- ---------------------------------------------------------------------------
-- invoices: per-job vs period invoices
-- ---------------------------------------------------------------------------
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'job' CHECK (kind IN ('job', 'period'));
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS period_start date;
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS period_end date;

-- ---------------------------------------------------------------------------
-- invoice_jobs: one invoice per job. Run the PRE-CHECK at the top first.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'invoice_jobs_job_id_key'
      AND conrelid = 'public.invoice_jobs'::regclass
  ) THEN
    ALTER TABLE public.invoice_jobs ADD CONSTRAINT invoice_jobs_job_id_key UNIQUE (job_id);
  END IF;
END
$$;

-- Make PostgREST pick up the new columns / FK immediately (the app selects them right away).
NOTIFY pgrst, 'reload schema';

-- Verify (read-only), expect 1 row per new column + both triggers + the constraint:
--   select table_name, column_name from information_schema.columns
--    where table_schema = 'public' and (
--      (table_name = 'clients' and column_name in ('company_name','unit_number')) or
--      (table_name in ('jobs','job_templates') and column_name = 'bill_to_client_id') or
--      (table_name = 'invoices' and column_name in ('kind','period_start','period_end')));
--   select tgname from pg_trigger where tgname like 'trg_%bill_to_same_tenant';
--   select conname from pg_constraint where conname = 'invoice_jobs_job_id_key';
