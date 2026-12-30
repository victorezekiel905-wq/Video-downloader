-- Swift Cipher: admin dashboard, promo time, payment safety
--
--  1. The super admin is tied to its own login (user id), not only to the email. If that login were ever
--     deleted, someone signing up again with the same email would NOT become admin.
--  2. Promo time: the admin can give Premium for days, weeks, months or years, or end it now.
--     Giving time also lifts a Stop (it is an approval).
--  3. Dashboard: all accounts, active Premium, expired, free trial, trial used up, unlimited, stopped,
--     paying customers, recent payments and money received (Live payments only).
--  4. Payments remember whether they were made in Flutterwave Test mode (no real money), and
--     Flutterwave's payment notices are logged so the admin can see that the webhook is connected.
--
-- Run after all earlier migrations. Safe to run more than once.

-- ---------------------------------------------------------------- 1. admin tied to its login

alter table public.admins add column if not exists user_id uuid;
update public.admins ad set user_id = u.id
  from auth.users u
 where ad.user_id is null and lower(u.email) = ad.email;

create or replace function public._is_admin(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.admins ad
      join auth.users u on lower(u.email) = ad.email
     where u.id = p_uid
       and (ad.user_id is null or ad.user_id = p_uid))
$$;

-- ---------------------------------------------------------------- 4. payment mode + notices

alter table public.payments add column if not exists live boolean;   -- false = Flutterwave Test mode

create table if not exists public.payment_events (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  source     text not null,          -- 'webhook' | 'return' | 'check'
  flw_tx_id  text,
  tx_ref     text,
  result     text
);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;
grant select, insert on public.payment_events to service_role;
grant usage, select on sequence public.payment_events_id_seq to service_role;
grant select on public.payments to service_role;

-- ---------------------------------------------------------------- 3. one row per account, for the dashboard

alter table public.admin_actions add column if not exists detail text;

-- (Dropped first: later updates add columns, and Postgres can't change a function's columns in place.)
drop function if exists public._admin_rows();
create or replace function public._admin_rows()
returns table (
  user_id uuid, email text, state text, is_admin boolean, premium boolean, unlimited boolean, suspended boolean,
  sub_expires_at timestamptz, free_used integer, devices bigint, platforms text, last_seen timestamptz,
  paid_count bigint, last_paid_at timestamptz, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select a.user_id, a.email,
         case when public._is_admin(a.user_id)              then 'admin'
              when a.suspended                              then 'stopped'
              when a.unlimited                              then 'unlimited'
              when a.sub_expires_at > now()                 then 'active'
              when a.sub_expires_at is not null             then 'expired'
              when a.free_used >= 7                         then 'trial_over'
              else 'trial' end,
         public._is_admin(a.user_id),
         public._premium(a),
         a.unlimited, a.suspended, a.sub_expires_at, a.free_used,
         (select count(*) from public.devices d where d.user_id = a.user_id),
         (select string_agg(distinct d.platform, ',' order by d.platform) from public.devices d where d.user_id = a.user_id),
         (select max(d.last_seen) from public.devices d where d.user_id = a.user_id),
         (select count(*) from public.payments p where p.user_id = a.user_id and p.status = 'paid' and p.live is not false),
         (select max(p.paid_at) from public.payments p where p.user_id = a.user_id and p.status = 'paid' and p.live is not false),
         a.created_at
    from public.accounts a
$$;

-- p_filter: all | active | expired | trial | trial_over | unlimited | stopped | paid | admins
drop function if exists public.admin_list_accounts(text, integer);
create or replace function public.admin_list_accounts(p_search text default '', p_limit integer default 200, p_filter text default 'all')
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_filter text := lower(coalesce(p_filter, 'all'));
  v_search text := trim(coalesce(p_search, ''));
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  if v_filter not in ('all', 'active', 'expired', 'trial', 'trial_over', 'unlimited', 'stopped', 'paid', 'admins') then
    v_filter := 'all';
  end if;
  return jsonb_build_object(
    'ok', true,
    'server_time', now(),
    'filter', v_filter,
    'totals', (select jsonb_build_object(
        'accounts',   count(*),
        'active',     count(*) filter (where r.state = 'active'),
        'expired',    count(*) filter (where r.state = 'expired'),
        'trial',      count(*) filter (where r.state = 'trial'),
        'trial_over', count(*) filter (where r.state = 'trial_over'),
        'unlimited',  count(*) filter (where r.state = 'unlimited'),
        'stopped',    count(*) filter (where r.state = 'stopped'),
        'paid',       count(*) filter (where r.paid_count > 0),
        'admins',     count(*) filter (where r.state = 'admin'),
        'premium',    count(*) filter (where r.premium),
        'seen_7d',    count(*) filter (where r.last_seen > now() - interval '7 days'))
      from public._admin_rows() r),
    'revenue', (select coalesce(jsonb_object_agg(x.currency, jsonb_build_object(
                   'all_time', x.total, 'last_30_days', x.recent, 'payments', x.n)), '{}'::jsonb)
                  from (select p.currency, sum(p.amount) as total, count(*) as n,
                               coalesce(sum(p.amount) filter (where p.paid_at > now() - interval '30 days'), 0) as recent
                          from public.payments p
                         where p.status = 'paid' and p.live is not false
                         group by p.currency) x),
    'accounts', coalesce((
      select jsonb_agg(to_jsonb(t) - 'user_id' order by t.created_at desc)
        from (
          select r.* from public._admin_rows() r
           where (v_search = '' or r.email ilike '%' || v_search || '%')
             and (v_filter = 'all'
                  or (v_filter = 'paid'   and r.paid_count > 0)
                  or (v_filter = 'admins' and r.state = 'admin')
                  or r.state = v_filter)
           order by r.created_at desc
           limit greatest(1, least(coalesce(p_limit, 200), 1000))
        ) t), '[]'::jsonb)
  );
end
$$;

-- Recent checkouts and payments (newest first), and the last notices from Flutterwave.
create or replace function public.admin_list_payments(p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  return jsonb_build_object(
    'ok', true,
    'server_time', now(),
    'payments', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at desc)
        from (select p.tx_ref, a.email, p.amount, p.currency, p.status, p.live, p.created_at, p.paid_at
                from public.payments p left join public.accounts a on a.user_id = p.user_id
               order by p.created_at desc
               limit greatest(1, least(coalesce(p_limit, 100), 500))) t), '[]'::jsonb),
    'last_webhook', (select to_jsonb(e) - 'id' from public.payment_events e where e.source = 'webhook' order by e.at desc limit 1),
    'events', coalesce((
      select jsonb_agg(to_jsonb(e) - 'id' order by e.at desc)
        from (select * from public.payment_events order by at desc limit 20) e), '[]'::jsonb)
  );
end
$$;

-- ---------------------------------------------------------------- 2. promo time (days / weeks / months / years)

-- p_action: 'grant' (add p_days of p_unit: days 1-3650, weeks 1-520, months 1-120, years 1-10),
--           'grant_days' (older apps: same as grant in days), 'end_premium' (end the Premium time now),
--           'unlimited_on', 'unlimited_off', 'stop' (pause; time is kept), 'resume', 'release_devices'.
drop function if exists public.admin_update_account(text, text, integer);
create or replace function public.admin_update_account(
  p_email text, p_action text, p_days integer default 30, p_unit text default 'days')
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_admin  text;
  v_email  text := lower(trim(coalesce(p_email, '')));
  v_acc    public.accounts%rowtype;
  v_unit   text := lower(trim(coalesce(p_unit, 'days')));
  v_max    integer;
  v_len    interval;
  v_detail text;
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  select lower(email) into v_admin from auth.users where id = v_uid;

  select * into v_acc from public.accounts where email = v_email for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_account',
      'message', v_email || ' has not signed in to Swift Cipher yet. Ask them to sign in once, then try again.');
  end if;

  case p_action
    when 'grant', 'grant_days' then
      if p_action = 'grant_days' then v_unit := 'days'; end if;
      v_max := case v_unit when 'days' then 3650 when 'weeks' then 520 when 'months' then 120 when 'years' then 10 end;
      if v_max is null then
        return jsonb_build_object('ok', false, 'error', 'bad_unit', 'message', 'Choose days, weeks, months or years.');
      end if;
      if p_days is null or p_days < 1 or p_days > v_max then
        return jsonb_build_object('ok', false, 'error', 'bad_days',
          'message', format('Choose between 1 and %s %s.', v_max, v_unit));
      end if;
      v_len := case v_unit when 'days'   then make_interval(days => p_days)
                           when 'weeks'  then make_interval(weeks => p_days)
                           when 'months' then make_interval(months => p_days)
                           else               make_interval(years => p_days) end;
      update public.accounts
         set sub_expires_at = greatest(coalesce(sub_expires_at, now()), now()) + v_len,
             suspended      = false
       where user_id = v_acc.user_id;
      v_detail := p_days || ' ' || case when p_days = 1 then rtrim(v_unit, 's') else v_unit end;
    when 'end_premium' then
      update public.accounts
         set sub_expires_at = case when sub_expires_at is null then null else least(sub_expires_at, now()) end
       where user_id = v_acc.user_id;
    when 'unlimited_on'    then update public.accounts set unlimited = true  where user_id = v_acc.user_id;
    when 'unlimited_off'   then update public.accounts set unlimited = false where user_id = v_acc.user_id;
    when 'stop'            then update public.accounts set suspended = true  where user_id = v_acc.user_id;
    when 'resume'          then update public.accounts set suspended = false where user_id = v_acc.user_id;
    when 'release_devices' then delete from public.devices where user_id = v_acc.user_id;
    else
      return jsonb_build_object('ok', false, 'error', 'bad_action', 'message', 'Unknown action.');
  end case;

  insert into public.admin_actions (admin_email, target_email, action, days, detail)
  values (v_admin, v_email, p_action,
          case when p_action in ('grant', 'grant_days') and v_unit = 'days' then p_days end, v_detail);

  return jsonb_build_object('ok', true) || public._status(v_acc.user_id);
end
$$;

-- ---------------------------------------------------------------- permissions

revoke all on function public._is_admin(uuid)                                    from public, anon, authenticated;
revoke all on function public._admin_rows()                                      from public, anon, authenticated;
revoke all on function public.admin_list_accounts(text, integer, text)           from public, anon;
revoke all on function public.admin_list_payments(integer)                       from public, anon;
revoke all on function public.admin_update_account(text, text, integer, text)    from public, anon;

grant execute on function public._is_admin(uuid)                                 to service_role;
grant execute on function public.admin_list_accounts(text, integer, text)        to authenticated;
grant execute on function public.admin_list_payments(integer)                    to authenticated;
grant execute on function public.admin_update_account(text, text, integer, text) to authenticated;
