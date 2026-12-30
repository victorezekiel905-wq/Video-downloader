-- Swift Cipher: one free trial per device, for good
--
--  1. A device's 7 free downloads can be claimed ONCE. The first account that registers a computer or
--     phone claims its free downloads, by every ID the device has (Windows machine ID, MAC address,
--     motherboard ID; Android device ID, hardware ID). The claim is permanent: deleting accounts,
--     freeing devices or reinstalling the app does not give the device a new free trial.
--  2. Another email on a claimed device can sign in, but gets NO free downloads there: it goes
--     straight to the payment window, and the admin dashboard flags it ("shared device").
--     (Before, a second email was refused outright and could not even pay.)
--  3. The account limit of 7 free downloads and 3 devices is unchanged, so free downloads can't be
--     multiplied by new emails on one device or by one email on many devices.
--  4. A forgotten password can still be reset on a device only by that device's first account, so
--     a shared computer (e.g. a cyber cafe) can't be used to take over someone else's account.
--
-- Run after all earlier migrations. Safe to run more than once. Older apps keep working: on a claimed
-- device they get "limit_reached" and open the payment window.

-- ---------------------------------------------------------------- 1. the claims ledger

create table if not exists public.trial_claims (
  ident      text primary key,                 -- 'd:'||device id | 'm:'||MAC hash | 'h:'||hardware ID hash
  user_id    uuid not null,                    -- the account that claimed it (kept even if it is deleted)
  created_at timestamptz not null default now()
);
alter table public.trial_claims enable row level security;
revoke all on public.trial_claims from anon, authenticated;

-- All the IDs of one device, as claim keys. Empty values are ignored (never shared by accident).
create or replace function public._device_idents(p_device_id text, p_mac_hash text, p_hw_hash text)
returns text[] language sql immutable as $$
  select array_remove(array['d:' || nullif(p_device_id, ''), 'm:' || nullif(p_mac_hash, ''), 'h:' || nullif(p_hw_hash, '')], null)
$$;

-- Devices registered before this update (each belonged to one account then): the earliest account on
-- each ID keeps the claim. Done once, on the first run only; after that, claims come from registrations.
insert into public.trial_claims (ident, user_id, created_at)
select distinct on (s.ident) s.ident, s.user_id, s.created_at
  from (select unnest(public._device_idents(d.device_id, d.mac_hash, d.hw_hash)) as ident, d.user_id, d.created_at
          from public.devices d) s
 where not exists (select 1 from public.trial_claims)
 order by s.ident, s.created_at
on conflict (ident) do nothing;

-- ---------------------------------------------------------------- 2. several accounts may use one device

-- A device row now belongs to (device, account), so a second account on the same computer gets its own row.
alter table public.devices drop constraint if exists devices_pkey;
alter table public.devices add constraint devices_pkey primary key (device_id, user_id);
create index if not exists devices_device_idx on public.devices(device_id);

-- ---------------------------------------------------------------- helpers

-- The OTHER account that claimed this device's free downloads first (null if none).
create or replace function public._trial_blocker(p_uid uuid, p_device_id text)
returns uuid language sql stable security definer set search_path = public as $$
  select c.user_id
    from public.devices d
    join public.trial_claims c on c.ident = any (public._device_idents(d.device_id, d.mac_hash, d.hw_hash))
   where d.device_id = p_device_id and d.user_id = p_uid and c.user_id <> p_uid
   order by c.created_at
   limit 1
$$;

-- The account's status as seen from one device: no free downloads on a device claimed by another account.
create or replace function public._device_status(p_uid uuid, p_device_id text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_s jsonb := public._status(p_uid);
  v_b uuid  := public._trial_blocker(p_uid, p_device_id);
begin
  if v_b is null then
    return v_s || jsonb_build_object('device_trial_used', false);
  end if;
  return v_s || jsonb_build_object(
    'free_left', 0,
    'device_trial_used', true,
    'device_owner', (select public._mask_email(a.email) from public.accounts a where a.user_id = v_b));
end
$$;

-- ---------------------------------------------------------------- before sign-in: is this device's trial used?

create or replace function public.device_owner_hint(p_device_id text, p_mac_hash text default null, p_hw_hash text default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('registered', true, 'trial_used', true,
              'email', (select public._mask_email(a.email) from public.accounts a where a.user_id = c.user_id))
       from public.trial_claims c
      where c.ident = any (public._device_idents(p_device_id, p_mac_hash, p_hw_hash))
      order by c.created_at
      limit 1),
    jsonb_build_object('registered', false))
$$;

-- ---------------------------------------------------------------- device registration

create or replace function public.register_device(
  p_device_id text, p_mac_hash text default null, p_hw_hash text default null,
  p_platform text default 'windows', p_label text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_email  text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_mac    text := nullif(p_mac_hash, '');
  v_hw     text := nullif(p_hw_hash, '');
  v_idents text[];
  v_mine   text;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if length(coalesce(p_device_id, '')) < 32 then raise exception 'invalid device id'; end if;
  v_idents := public._device_idents(p_device_id, v_mac, v_hw);

  insert into public.accounts (user_id, email) values (v_uid, v_email)
  on conflict (user_id) do nothing;

  -- One registration at a time, so two sign-ins at the same moment can't both claim a device.
  perform pg_advisory_xact_lock(hashtext('swiftcipher-register'));

  -- This account's record of this device: same machine ID, or the same MAC / hardware ID
  -- (e.g. after reinstalling Windows, which gives a new machine ID).
  select d.device_id into v_mine
    from public.devices d
   where d.user_id = v_uid
     and (d.device_id = p_device_id
          or (v_mac is not null and d.mac_hash = v_mac)
          or (v_hw  is not null and d.hw_hash  = v_hw))
   order by (d.device_id = p_device_id) desc, d.created_at
   limit 1;

  if v_mine is not null then
    update public.devices
       set device_id = p_device_id, last_seen = now(),
           mac_hash  = coalesce(v_mac, mac_hash),
           hw_hash   = coalesce(v_hw, hw_hash),
           label     = coalesce(p_label, label)
     where device_id = v_mine and user_id = v_uid;
  else
    if (select count(*) from public.devices where user_id = v_uid) >= 3 then
      return jsonb_build_object('ok', false, 'error', 'too_many_devices',
        'message', 'This account is already used on 3 devices. Contact support to move it to this device.');
    end if;
    insert into public.devices (device_id, mac_hash, hw_hash, user_id, platform, label)
    values (p_device_id, v_mac, v_hw, v_uid, coalesce(p_platform, 'windows'), p_label);
  end if;

  -- The first account on a device claims its free downloads, for good. If any of this device's IDs
  -- was claimed by another account, nothing is claimed: this account must subscribe to use it.
  if not exists (select 1 from public.trial_claims c where c.ident = any (v_idents) and c.user_id <> v_uid) then
    insert into public.trial_claims (ident, user_id)
    select i, v_uid from unnest(v_idents) i
    on conflict (ident) do nothing;
  end if;

  return jsonb_build_object('ok', true) || public._device_status(v_uid, p_device_id);
end
$$;

create or replace function public.get_status(p_device_id text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;
  return jsonb_build_object('ok', true) || public._device_status(v_uid, p_device_id);
end
$$;

-- ---------------------------------------------------------------- downloads

create or replace function public.consume_use(
  p_device_id text, p_kind text default null, p_url text default null, p_units integer default 1)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_acc     public.accounts%rowtype;
  v_units   integer := coalesce(p_units, 1);
  v_free    boolean;
  v_id      bigint;
  v_blocker uuid;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if v_units < 1 or v_units > 5000 then raise exception 'invalid units'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;

  select * into v_acc from public.accounts where user_id = v_uid for update;

  if public._is_admin(v_uid) or public._premium(v_acc) then
    v_free := false;
  else
    -- Free downloads only on a device whose free trial belongs to this account.
    v_blocker := public._trial_blocker(v_uid, p_device_id);
    if v_blocker is not null then
      return jsonb_build_object('ok', false, 'error', 'limit_reached', 'reason', 'device_trial_used',
        'message', 'The free downloads on this device were already used by another account. Subscribe to download with this account.')
        || public._device_status(v_uid, p_device_id);
    end if;
    if v_acc.free_used + v_units <= 7 then
      v_free := true;
      update public.accounts set free_used = free_used + v_units where user_id = v_uid;
    elsif v_acc.free_used < 7 then
      return jsonb_build_object('ok', false, 'error', 'not_enough_free',
        'message', format('This has %s videos but you have %s free download(s) left. Go Premium to download it all.',
                          v_units, 7 - v_acc.free_used)) || public._device_status(v_uid, p_device_id);
    else
      return jsonb_build_object('ok', false, 'error', 'limit_reached') || public._device_status(v_uid, p_device_id);
    end if;
  end if;

  insert into public.usage_log (user_id, device_id, kind, url, was_free, units)
  values (v_uid, p_device_id, p_kind, left(p_url, 500), v_free, v_units)
  returning id into v_id;

  update public.devices set last_seen = now() where device_id = p_device_id and user_id = v_uid;
  return jsonb_build_object('ok', true, 'use_id', v_id, 'units', v_units) || public._device_status(v_uid, p_device_id);
end
$$;

-- Gives free downloads back when a download failed or was cancelled. At most 3 in an account's
-- lifetime, only within 6 hours, and only once per use. (Unchanged, except the status it returns.)
create or replace function public.refund_use(p_use_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_use  public.usage_log%rowtype;
  v_acc  public.accounts%rowtype;
  v_back integer;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  select * into v_acc from public.accounts where user_id = v_uid for update;

  select * into v_use from public.usage_log
   where id = p_use_id and user_id = v_uid and not refunded and created_at > now() - interval '6 hours'
   for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_refundable') || public._status(v_uid); end if;

  update public.usage_log set refunded = true where id = p_use_id;
  if not v_use.was_free then
    return jsonb_build_object('ok', true, 'refunded', 0) || public._device_status(v_uid, v_use.device_id);
  end if;

  v_back := least(v_use.units, greatest(3 - v_acc.free_refunds, 0));
  if v_back > 0 then
    update public.accounts
       set free_used = greatest(free_used - v_back, 0), free_refunds = free_refunds + v_back
     where user_id = v_uid;
  end if;
  return jsonb_build_object('ok', true, 'refunded', v_back) || public._device_status(v_uid, v_use.device_id);
end
$$;

-- ---------------------------------------------------------------- forgotten password on a device

-- Only the account that owns this device's free trial (its first account) may reset its password
-- here. "No such account" and "not this device" get the same answer.
create or replace function public.reset_password_on_device(p_email text, p_device_id text, p_new_password text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid;
begin
  if length(coalesce(p_new_password, '')) < 6 then
    return jsonb_build_object('ok', false, 'error', 'weak_password', 'message', 'Choose a password with at least 6 characters.');
  end if;
  select a.user_id into v_uid
    from public.accounts a
    join public.devices d on d.user_id = a.user_id
   where a.email = lower(trim(coalesce(p_email, ''))) and d.device_id = p_device_id
   limit 1;
  if v_uid is null or public._trial_blocker(v_uid, p_device_id) is not null then
    return jsonb_build_object('ok', false, 'error', 'not_this_device',
      'message', 'For your safety, a forgotten password can only be changed on the computer or phone where this account was first used. Otherwise, please contact Swift Cipher support.');
  end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf', 10)), updated_at = now()
   where id = v_uid;
  return jsonb_build_object('ok', true);
end
$$;

-- ---------------------------------------------------------------- admin dashboard: flag shared devices

drop function if exists public._admin_rows();
create or replace function public._admin_rows()
returns table (
  user_id uuid, email text, state text, is_admin boolean, premium boolean, unlimited boolean, suspended boolean,
  sub_expires_at timestamptz, free_used integer, devices bigint, platforms text, last_seen timestamptz,
  paid_count bigint, last_paid_at timestamptz, created_at timestamptz, shared_device boolean, device_owner text)
language sql stable security definer set search_path = public as $$
  select a.user_id, a.email,
         case when public._is_admin(a.user_id)              then 'admin'
              when a.suspended                              then 'stopped'
              when a.unlimited                              then 'unlimited'
              when a.sub_expires_at > now()                 then 'active'
              when a.sub_expires_at is not null             then 'expired'
              when a.free_used >= 7 or sh.owner is not null then 'trial_over'
              else 'trial' end,
         public._is_admin(a.user_id),
         public._premium(a),
         a.unlimited, a.suspended, a.sub_expires_at, a.free_used,
         (select count(*) from public.devices d where d.user_id = a.user_id),
         (select string_agg(distinct d.platform, ',' order by d.platform) from public.devices d where d.user_id = a.user_id),
         (select max(d.last_seen) from public.devices d where d.user_id = a.user_id),
         (select count(*) from public.payments p where p.user_id = a.user_id and p.status = 'paid' and p.live is not false),
         (select max(p.paid_at) from public.payments p where p.user_id = a.user_id and p.status = 'paid' and p.live is not false),
         a.created_at,
         sh.owner is not null,
         (select o.email from public.accounts o where o.user_id = sh.owner)
    from public.accounts a
    -- Flagged: signed in on a device whose free downloads another account used (admins never are).
    left join lateral (
      select b.owner
        from (select public._trial_blocker(a.user_id, d.device_id) as owner
                from public.devices d where d.user_id = a.user_id) b
       where b.owner is not null and not public._is_admin(a.user_id)
       limit 1) sh on true
$$;

-- p_filter: all | active | expired | trial | trial_over | unlimited | stopped | paid | admins | flagged
create or replace function public.admin_list_accounts(p_search text default '', p_limit integer default 200, p_filter text default 'all')
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_filter text := lower(coalesce(p_filter, 'all'));
  v_search text := trim(coalesce(p_search, ''));
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  if v_filter not in ('all', 'active', 'expired', 'trial', 'trial_over', 'unlimited', 'stopped', 'paid', 'admins', 'flagged') then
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
        'flagged',    count(*) filter (where r.shared_device),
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
                  or (v_filter = 'paid'    and r.paid_count > 0)
                  or (v_filter = 'admins'  and r.state = 'admin')
                  or (v_filter = 'flagged' and r.shared_device)
                  or r.state = v_filter)
           order by r.created_at desc
           limit greatest(1, least(coalesce(p_limit, 200), 1000))
        ) t), '[]'::jsonb)
  );
end
$$;

-- ---------------------------------------------------------------- permissions

revoke all on function public._device_idents(text, text, text)                  from public, anon, authenticated;
revoke all on function public._trial_blocker(uuid, text)                        from public, anon, authenticated;
revoke all on function public._device_status(uuid, text)                        from public, anon, authenticated;
revoke all on function public._admin_rows()                                     from public, anon, authenticated;
revoke all on function public.device_owner_hint(text, text, text)               from public;
revoke all on function public.register_device(text, text, text, text, text)     from public, anon;
revoke all on function public.get_status(text)                                  from public, anon;
revoke all on function public.consume_use(text, text, text, integer)            from public, anon;
revoke all on function public.refund_use(bigint)                                from public, anon;
revoke all on function public.reset_password_on_device(text, text, text)        from public;
revoke all on function public.admin_list_accounts(text, integer, text)          from public, anon;

grant execute on function public.device_owner_hint(text, text, text)            to anon, authenticated;
grant execute on function public.register_device(text, text, text, text, text)  to authenticated;
grant execute on function public.get_status(text)                               to authenticated;
grant execute on function public.consume_use(text, text, text, integer)         to authenticated;
grant execute on function public.refund_use(bigint)                             to authenticated;
grant execute on function public.reset_password_on_device(text, text, text)     to anon, authenticated;
grant execute on function public.admin_list_accounts(text, integer, text)       to authenticated;
