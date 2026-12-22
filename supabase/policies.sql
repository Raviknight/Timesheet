-- policies.sql
--
-- Phase 3, Step 2: Row-Level Security for Time Sheet on Supabase.
-- Run this ONCE, in the SQL Editor, AFTER schema.sql.
--
-- Source of truth: docs/PHASE_3_PLAN.md ("Row-Level Security (RLS) policies").
-- Reproduced verbatim from the plan; the plan is the reviewed design.
--
-- Principle: every table has RLS enabled and every query implicitly filters
-- by the authenticated user. Get this right once, never worry about app-layer
-- data leaks. Note: a `for all ... using (...)` policy with no `with check`
-- applies the `using` expression to INSERT as well, so writes are guarded too.
--
-- Verify after running: Table Editor in the sidebar should show a green RLS
-- shield on every table. Then test with two accounts in incognito windows
-- (PHASE_3_PLAN.md "Risks") before trusting it.
--
-- NOTE: Companies SELECT and INSERT policies, and the company_members
-- ALL policy, were loosened during Phase 3 Step 5a debugging.
-- The original strict versions caused infinite recursion (company_members
-- ALL policy) and an unresolved RLS rejection on company INSERT despite
-- correct auth.uid() values. See docs/CONTEXT.md for the full debugging
-- story. As of 0.4 entries and pays are membership-scoped (member_id in the
-- caller's company_members rows), no longer user_id-scoped. As of 0.6
-- companies SELECT is owner-or-member, INSERT is owner-only, and an
-- explicit owner-only DELETE replaces the implicit USING(true) coverage.

-- Enable RLS on all tables
alter table profiles         enable row level security;
alter table companies        enable row level security;
alter table company_members  enable row level security;
alter table settings         enable row level security;
alter table time_off_types   enable row level security;
alter table entries          enable row level security;
alter table pays             enable row level security;

-- Profiles: users can only see and edit their own profile
create policy "Users can view own profile"   on profiles for select using (auth.uid() = user_id);
create policy "Users can update own profile" on profiles for update using (auth.uid() = user_id);
create policy "Users can insert own profile" on profiles for insert with check (auth.uid() = user_id);

-- Companies (0.6, post-tightening):
--   Two SELECT policies, OR'd by Postgres RLS:
--     1. "Owners can view"  - owner_user_id = auth.uid(). Covers bootstrap
--        and createCompany RETURNING clauses (when no company_members row
--        exists yet for the new company) plus self-owned reads.
--     2. "Members can view" - id in the user's company_members. Covers
--        post-bootstrap reads and joined-employee reads.
--   INSERT: owner_user_id must match auth.uid() (can only create your own).
--   UPDATE: existing "Owners can update".
--   DELETE: owner only (explicit; the old USING(true) SELECT no longer
--           covers it implicitly).
create policy "Owners can view companies" on companies for select
  using (owner_user_id = auth.uid());
create policy "Members can view companies" on companies for select
  using (id in (select company_id from company_members where user_id = auth.uid()));
create policy "Owners can update companies" on companies for update
  using (owner_user_id = auth.uid());
create policy "Owners can create companies" on companies for insert
  with check (owner_user_id = auth.uid());
create policy "Owners can delete companies" on companies for delete
  using (owner_user_id = auth.uid());

-- company_members: members see their own memberships
create policy "Users see own memberships" on company_members for select
  using (user_id = auth.uid());
-- Writes: own row in a company the caller owns. The old FOR ALL
-- "Users manage own memberships" (user_id = auth.uid() only) let any user
-- join any company; replaced by migrations/2026-12-22-lock-company-members.sql.
-- Ownership goes through a SECURITY DEFINER helper so this policy never
-- reads companies under RLS (avoids the earlier recursion).
create or replace function public.is_company_owner(cid uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.companies
                  where id = cid and owner_user_id = auth.uid());
$$;
revoke all on function public.is_company_owner(uuid) from public;
grant execute on function public.is_company_owner(uuid) to authenticated;

create policy "Owners insert own membership" on company_members for insert
  with check (user_id = auth.uid() and public.is_company_owner(company_id));
create policy "Owners update own membership" on company_members for update
  using      (user_id = auth.uid() and public.is_company_owner(company_id))
  with check (user_id = auth.uid() and public.is_company_owner(company_id));
create policy "Owners delete own membership" on company_members for delete
  using (user_id = auth.uid() and public.is_company_owner(company_id));

-- Settings, entries, pays, time_off_types: all scoped to user
create policy "Users access own settings" on settings for all using (auth.uid() = user_id);
create policy "Members access own entries" on entries for all
  using (
    member_id in (
      select id from company_members where user_id = auth.uid()
    )
  );
create policy "Members access own pays" on pays for all
  using (
    member_id in (
      select id from company_members where user_id = auth.uid()
    )
  );
create policy "Members access company time-off types" on time_off_types for all
  using (company_id in (select company_id from company_members where user_id = auth.uid()));

-- Estimator settings and history (v5): both user-scoped, mirroring the
-- settings table pattern. Estimator is a personal-planning feature, so access
-- is gated on user_id (not membership) regardless of the optional member_id
-- context column on estimate_history.
alter table estimator_settings enable row level security;
alter table estimate_history    enable row level security;

create policy "Users access own estimator settings"
  on estimator_settings for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users access own estimate history"
  on estimate_history for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
