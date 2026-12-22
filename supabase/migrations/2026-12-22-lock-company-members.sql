-- 2026-12-22-lock-company-members.sql
--
-- Security fix: close the open company_members write policy.
--
-- Before: "Users manage own memberships" was FOR ALL with
--   USING / WITH CHECK (user_id = auth.uid()).
-- Any signed-in user could INSERT a row {company_id: <any company>,
-- user_id: themselves, role: 'owner'} and so join any company. That gave
-- them SELECT on the company (via "Members can view companies") and full
-- read/write/delete on its time_off_types (membership-scoped policy).
--
-- After: SELECT is unchanged (own rows). INSERT, UPDATE and DELETE require
-- that the row is the caller's own AND the caller owns the company. This
-- matches what the app does today: bootstrapNewUser and createCompany insert
-- an owner row for a company the user just created, and the settings save
-- updates the caller's own row.
--
-- Ownership is checked through a SECURITY DEFINER helper so the policy does
-- not query companies under RLS (companies policies read company_members,
-- and the earlier recursion bug came from policies referencing each other).
--
-- When joined employees ship (Phase 4), owner-managed inserts for other users
-- need their own policy; this one intentionally does not allow them.
--
-- Run in the Supabase SQL Editor. Idempotent.

begin;

create or replace function public.is_company_owner(cid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.companies
     where id = cid
       and owner_user_id = auth.uid()
  );
$$;

revoke all on function public.is_company_owner(uuid) from public;
grant execute on function public.is_company_owner(uuid) to authenticated;

drop policy if exists "Users manage own memberships" on company_members;
drop policy if exists "Owners insert own membership" on company_members;
drop policy if exists "Owners update own membership" on company_members;
drop policy if exists "Owners delete own membership" on company_members;

-- SELECT stays as "Users see own memberships" (user_id = auth.uid()).

create policy "Owners insert own membership" on company_members for insert
  with check (user_id = auth.uid() and public.is_company_owner(company_id));

create policy "Owners update own membership" on company_members for update
  using      (user_id = auth.uid() and public.is_company_owner(company_id))
  with check (user_id = auth.uid() and public.is_company_owner(company_id));

create policy "Owners delete own membership" on company_members for delete
  using (user_id = auth.uid() and public.is_company_owner(company_id));

commit;

-- ---------------------------------------------------------------------------
-- Check for rows created through the old hole: a claimed membership whose
-- user does not own the company. In personal mode this should return 0 rows.
-- Inspect any results before deleting them.
--
-- select m.id, m.company_id, c.name, m.user_id, m.role, m.joined_at
--   from company_members m
--   join companies c on c.id = m.company_id
--  where m.user_id is not null
--    and m.user_id <> c.owner_user_id;
--
-- Also look for time-off types carrying HTML (planted XSS payloads):
--
-- select id, company_id, code, label from time_off_types
--  where code ~ '[<>"'']' or label ~ '[<>"'']';
