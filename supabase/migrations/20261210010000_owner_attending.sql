-- Wingmom / helper-only vs owner-attending jobs.
-- Run in the Supabase SQL Editor BEFORE deploying this release: the app's job
-- list (SELECT_LIST) selects jobs.owner_attending and PostgREST will 400 without it.
-- Purely additive, idempotent, nullable, no default, no backfill:
--   - Nobody assigned -> owner's job (always attends; new saves write NULL).
--   - Someone assigned -> true = owner is going too; false or NULL = helper-only.
--     Legacy rows stay NULL so Finance mileage keeps counting them until
--     explicitly saved as false.
-- Row-scoped RLS already covers new columns; no policy change needed.
--
-- DOWN (manual rollback):
--   ALTER TABLE public.jobs DROP COLUMN IF EXISTS owner_attending;
--   NOTIFY pgrst, 'reload schema';

ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS owner_attending boolean;

NOTIFY pgrst, 'reload schema';

-- Verify (expect 1 row: table_name='jobs', column_name='owner_attending', data_type='boolean', is_nullable='YES'):
--   SELECT table_name, column_name, data_type, is_nullable, column_default
--   FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND table_name = 'jobs'
--     AND column_name = 'owner_attending';
