-- Swift Cipher: stop free-trial farming with virtual machines, emulators and faked device IDs
--
--  1. Virtual machines, Android emulators and rooted phones get no free downloads. The apps report
--     what they see (VMware, VirtualBox, Hyper-V, QEMU, emulator builds, "su", ...). Paying works
--     there as usual; only the free trial is withheld.
--  2. More hardware IDs per Windows PC: system disk serial, BIOS serial and motherboard serial.
--     Tools that fake the machine ID, MAC address and SMBIOS UUID rarely change all of these, so a
--     "new" device with the same disk is still recognised. (Only for new devices: a computer that
--     already had its free trial is never re-judged by these IDs, so a serial that two computers
--     happen to share can't take an existing customer's free downloads away.)
--  3. The one check a faked or modified app can't skip: the internet connection. At most 3 new free
--     trials per internet connection, FOR GOOD. No daily, monthly or yearly reset, and waiting never
--     unlocks anything. Change the number with:  update public.trial_rules set per_network_total = 1;
--     The address is read from Cloudflare's cf-connecting-ip header (set by Supabase's edge, not by
--     the caller), else the LAST x-forwarded-for entry (the one Supabase's proxy adds). The first
--     x-forwarded-for entry is ignored on purpose: callers can write anything there. Only a hash
--     of the address is stored.
--  4. A new account on an OLD app (before 0.1.3, without the virtual-machine check) gets no free
--     downloads until it updates, so an old copy can't be used to get around rule 1.
--  5. These rules apply to an account's FIRST free trial only. An account that already has its
--     trial can sign in on its 2nd and 3rd device as before (its 7 free downloads are shared).
--     The 7 free downloads themselves never reset: 7 in total per account, once per device.
--  6. The admin dashboard's "Flagged" list now also shows accounts held back by these rules.
--
-- Run after 20261230000000_device_trial.sql. Safe to run more than once.

-- ---------------------------------------------------------------- 1. storage

alter table public.devices add column if not exists extra_idents text[];   -- 'x:'||hash of disk / BIOS / board serials
alter table public.devices add column if not exists env jsonb;             -- what the app saw: {"virtual":true,"signs":[...]}
alter table public.devices add column if not exists trial_hold text;       -- 'virtual' | 'network' | 'update' | null

create table if not exists public.trial_networks (
  id         bigserial primary key,
  net        text not null,                    -- sha256 of the connection's address (IPv6: its /64)
  user_id    uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists trial_networks_net_idx on public.trial_networks (net, created_at);

create table if not exists public.trial_rules (
  id                boolean primary key default true check (id),   -- exactly one row
  per_network_total integer not null default 3,     -- new free trials per internet connection, for good
  block_virtual     boolean not null default true,  -- no free trial on virtual machines / emulators / rooted phones
  require_app_check boolean not null default true   -- no free trial for apps older than 0.1.3
);
alter table public.trial_rules add column if not exists per_network_total integer not null default 3;
alter table public.trial_rules add column if not exists require_app_check boolean not null default true;
alter table public.trial_rules drop column if exists per_network_day;      -- no time windows
alter table public.trial_rules drop column if exists per_network_month;
insert into public.trial_rules default values on conflict do nothing;

alter table public.trial_networks enable row level security;
alter table public.trial_rules    enable row level security;
revoke all on public.trial_networks from anon, authenticated;
revoke all on public.trial_rules    from anon, authenticated;
revoke all on sequence public.trial_networks_id_seq from anon, authenticated;

-- ---------------------------------------------------------------- 2. helpers

-- The caller's internet connection, hashed (null when unknown, e.g. called from the SQL editor).
create or replace function public._client_net()
returns text language plpgsql stable set search_path = public as $$
declare
  v_h  jsonb;
  v_ip text;
  v_in inet;
begin
  begin
    v_h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    return null;
  end;
  if v_h is null then return null; end if;
  v_ip := nullif(trim(v_h ->> 'cf-connecting-ip'), '');
  if v_ip is null then
    v_ip := nullif(trim(reverse(split_part(reverse(coalesce(v_h ->> 'x-forwarded-for', '')), ',', 1))), '');
  end if;
  if v_ip is null then return null; end if;
  begin
    v_in := v_ip::inet;
  exception when others then
    return null;
  end;
  v_ip := case when family(v_in) = 6 then host(network(set_masklen(v_in, 64))) || '/64' else host(v_in) end;
  return encode(extensions.digest('swiftcipher-net:' || v_ip, 'sha256'), 'hex');
end
$$;

-- Extra hardware IDs as claim keys: only well-formed hashes, at most 6.
create or replace function public._extra_idents(p_extra text[])
returns text[] language sql immutable as $$
  select coalesce(array_agg('x:' || e order by e), '{}')
    from (select distinct lower(e) as e from unnest(coalesce(p_extra, '{}')) e
           where lower(e) ~ '^[0-9a-f]{64}$' limit 6) s
$$;

-- The OTHER account that claimed this device's free downloads first (null if none). The extra
-- hardware IDs count only for a device this account has no claim on yet (see note 2 above).
create or replace function public._trial_blocker(p_uid uuid, p_device_id text)
returns uuid language sql stable security definer set search_path = public as $$
  select c.user_id
    from public.devices d
    cross join lateral (select public._device_idents(d.device_id, d.mac_hash, d.hw_hash) as core) k
    join public.trial_claims c
      on c.ident = any (k.core || case
           when exists (select 1 from public.trial_claims o where o.user_id = p_uid and o.ident = any (k.core))
           then '{}'::text[] else coalesce(d.extra_idents, '{}') end)
   where d.device_id = p_device_id and d.user_id = p_uid and c.user_id <> p_uid
   order by c.created_at
   limit 1
$$;

-- Why this account gets no free downloads on this device yet ('virtual' | 'network' | 'pending'),
-- or null. Accounts that already have their free trial are never held.
create or replace function public._trial_hold(p_uid uuid, p_device_id text)
returns text language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from public.trial_claims c where c.user_id = p_uid) then null
              else coalesce(d.trial_hold, 'pending') end
    from public.devices d
   where d.device_id = p_device_id and d.user_id = p_uid
$$;

create or replace function public._hold_message(p_hold text)
returns text language sql immutable as $$
  select case p_hold
    when 'virtual' then 'Free downloads are not available on virtual machines, emulators or rooted phones. Subscribe to download here, or use Swift Cipher on a regular computer or phone.'
    when 'network' then 'The free downloads for this internet connection have already been used by other accounts. Subscribe to download.'
    when 'update'  then 'Please update Swift Cipher from the website to get your free downloads, or subscribe to download now.'
    when 'pending' then 'Your free downloads are being set up. Please try again in a moment.'
  end
$$;

-- Gives this account its free trial on this device, if it may have it. Returns the hold reason or null.
create or replace function public._try_claim(p_uid uuid, p_device_id text)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_d     public.devices%rowtype;
  v_all   text[];
  v_rules public.trial_rules%rowtype;
  v_net   text;
  v_hold  text;
begin
  perform pg_advisory_xact_lock(hashtext('swiftcipher-register'));
  select * into v_d from public.devices where device_id = p_device_id and user_id = p_uid;
  if not found then return null; end if;
  -- Another account already used this device's free downloads: nothing to claim here.
  if public._trial_blocker(p_uid, p_device_id) is not null then return null; end if;
  v_all := public._device_idents(v_d.device_id, v_d.mac_hash, v_d.hw_hash) || coalesce(v_d.extra_idents, '{}');

  -- Not this account's first trial: just record this device as theirs too.
  if exists (select 1 from public.trial_claims where user_id = p_uid) then
    insert into public.trial_claims (ident, user_id) select i, p_uid from unnest(v_all) i on conflict (ident) do nothing;
    update public.devices set trial_hold = null where device_id = p_device_id and user_id = p_uid and trial_hold is not null;
    return null;
  end if;

  select * into v_rules from public.trial_rules limit 1;
  if coalesce(v_rules.require_app_check, true) and v_d.env is null then
    v_hold := 'update';                                    -- app older than 0.1.3: no virtual-machine check
  elsif coalesce(v_rules.block_virtual, true)
     and (coalesce((v_d.env ->> 'virtual')::boolean, false) or coalesce((v_d.env ->> 'rooted')::boolean, false)) then
    v_hold := 'virtual';
  else
    -- Free trials already given on this internet connection, ever (no time window).
    v_net := public._client_net();
    if v_net is not null and
       (select count(*) from public.trial_networks t where t.net = v_net) >= coalesce(v_rules.per_network_total, 3) then
      v_hold := 'network';
    end if;
  end if;

  if v_hold is not null then
    update public.devices set trial_hold = v_hold where device_id = p_device_id and user_id = p_uid;
    return v_hold;
  end if;

  insert into public.trial_claims (ident, user_id) select i, p_uid from unnest(v_all) i on conflict (ident) do nothing;
  if v_net is not null then insert into public.trial_networks (net, user_id) values (v_net, p_uid); end if;
  update public.devices set trial_hold = null where device_id = p_device_id and user_id = p_uid;
  return null;
end
$$;

-- Claims if the account has no trial yet and now qualifies (e.g. it updated an old app). Waiting never
-- qualifies anyone: the connection count only goes up.
create or replace function public._claim_if_needed(p_uid uuid, p_device_id text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.trial_claims where user_id = p_uid) then
    perform public._try_claim(p_uid, p_device_id);
  end if;
end
$$;

-- The account's status as seen from one device.
create or replace function public._device_status(p_uid uuid, p_device_id text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_s    jsonb := public._status(p_uid);
  v_b    uuid  := public._trial_blocker(p_uid, p_device_id);
  v_hold text;
begin
  if v_b is not null then
    return v_s || jsonb_build_object(
      'free_left', 0,
      'device_trial_used', true,
      'device_owner', (select public._mask_email(a.email) from public.accounts a where a.user_id = v_b));
  end if;
  v_hold := public._trial_hold(p_uid, p_device_id);
  if v_hold is not null then
    return v_s || jsonb_build_object('free_left', 0, 'device_trial_used', false,
      'trial_hold', v_hold, 'trial_message', public._hold_message(v_hold));
  end if;
  return v_s || jsonb_build_object('device_trial_used', false);
end
$$;

-- ---------------------------------------------------------------- 3. app-facing functions

drop function if exists public.device_owner_hint(text, text, text);
create or replace function public.device_owner_hint(
  p_device_id text, p_mac_hash text default null, p_hw_hash text default null, p_extra text[] default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('registered', true, 'trial_used', true,
              'email', (select public._mask_email(a.email) from public.accounts a where a.user_id = c.user_id))
       from public.trial_claims c
      where c.ident = any (public._device_idents(p_device_id, p_mac_hash, p_hw_hash) || public._extra_idents(p_extra))
      order by c.created_at
      limit 1),
    jsonb_build_object('registered', false))
$$;

drop function if exists public.register_device(text, text, text, text, text);
create or replace function public.register_device(
  p_device_id text, p_mac_hash text default null, p_hw_hash text default null,
  p_platform text default 'windows', p_label text default null,
  p_extra text[] default null, p_check jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_mac   text := nullif(p_mac_hash, '');
  v_hw    text := nullif(p_hw_hash, '');
  v_extra text[] := nullif(public._extra_idents(p_extra), '{}');
  v_env   jsonb := case when jsonb_typeof(p_check) = 'object' and length(p_check::text) <= 2000 then p_check end;
  v_mine  text;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if length(coalesce(p_device_id, '')) < 32 then raise exception 'invalid device id'; end if;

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
       set device_id    = p_device_id, last_seen = now(),
           mac_hash     = coalesce(v_mac, mac_hash),
           hw_hash      = coalesce(v_hw, hw_hash),
           extra_idents = coalesce(v_extra, extra_idents),
           env          = coalesce(v_env, env),
           label        = coalesce(p_label, label)
     where device_id = v_mine and user_id = v_uid;
  else
    if (select count(*) from public.devices where user_id = v_uid) >= 3 then
      return jsonb_build_object('ok', false, 'error', 'too_many_devices',
        'message', 'This account is already used on 3 devices. Contact support to move it to this device.');
    end if;
    insert into public.devices (device_id, mac_hash, hw_hash, extra_idents, env, user_id, platform, label)
    values (p_device_id, v_mac, v_hw, v_extra, v_env, v_uid, coalesce(p_platform, 'windows'), p_label);
  end if;

  perform public._try_claim(v_uid, p_device_id);
  return jsonb_build_object('ok', true) || public._device_status(v_uid, p_device_id);
end
$$;

-- Now also retries a held free trial, so it is no longer "stable".
create or replace function public.get_status(p_device_id text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;
  perform public._claim_if_needed(v_uid, p_device_id);
  return jsonb_build_object('ok', true) || public._device_status(v_uid, p_device_id);
end
$$;

create or replace function public.consume_use(
  p_device_id text, p_kind text default null, p_url text default null, p_units integer default 1)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_acc     public.accounts%rowtype;
  v_units   integer := coalesce(p_units, 1);
  v_free    boolean;
  v_id      bigint;
  v_hold    text;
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
    if public._trial_blocker(v_uid, p_device_id) is not null then
      return jsonb_build_object('ok', false, 'error', 'limit_reached', 'reason', 'device_trial_used',
        'message', 'The free downloads on this device were already used by another account. Subscribe to download with this account.')
        || public._device_status(v_uid, p_device_id);
    end if;
    perform public._claim_if_needed(v_uid, p_device_id);
    v_hold := public._trial_hold(v_uid, p_device_id);
    if v_hold is not null then
      return jsonb_build_object('ok', false, 'error', 'limit_reached', 'reason', 'trial_' || v_hold,
        'message', public._hold_message(v_hold)) || public._device_status(v_uid, p_device_id);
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

-- ---------------------------------------------------------------- 4. admin dashboard

drop function if exists public._admin_rows();
create or replace function public._admin_rows()
returns table (
  user_id uuid, email text, state text, is_admin boolean, premium boolean, unlimited boolean, suspended boolean,
  sub_expires_at timestamptz, free_used integer, devices bigint, platforms text, last_seen timestamptz,
  paid_count bigint, last_paid_at timestamptz, created_at timestamptz, shared_device boolean, device_owner text,
  trial_hold text)
language sql stable security definer set search_path = public as $$
  select a.user_id, a.email,
         case when public._is_admin(a.user_id)              then 'admin'
              when a.suspended                              then 'stopped'
              when a.unlimited                              then 'unlimited'
              when a.sub_expires_at > now()                 then 'active'
              when a.sub_expires_at is not null             then 'expired'
              when a.free_used >= 7 or sh.owner is not null
                   or th.hold is not null                   then 'trial_over'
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
         (select o.email from public.accounts o where o.user_id = sh.owner),
         th.hold
    from public.accounts a
    -- Flagged: signed in on a device whose free downloads another account used (admins never are).
    left join lateral (
      select b.owner
        from (select public._trial_blocker(a.user_id, d.device_id) as owner
                from public.devices d where d.user_id = a.user_id) b
       where b.owner is not null and not public._is_admin(a.user_id)
       limit 1) sh on true
    -- Flagged: free trial held back (virtual machine / emulator / rooted, or too many on one connection).
    -- Not once they pay: a paying customer on a virtual machine is a customer, not a problem.
    left join lateral (
      select d.trial_hold as hold
        from public.devices d
       where d.user_id = a.user_id and d.trial_hold is not null and not public._is_admin(a.user_id)
         and not public._premium(a) and not a.unlimited
         and not exists (select 1 from public.trial_claims c where c.user_id = a.user_id)
       order by (d.trial_hold = 'virtual') desc
       limit 1) th on true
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
        'flagged',    count(*) filter (where r.shared_device or r.trial_hold is not null),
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
                  or (v_filter = 'flagged' and (r.shared_device or r.trial_hold is not null))
                  or r.state = v_filter)
           order by r.created_at desc
           limit greatest(1, least(coalesce(p_limit, 200), 1000))
        ) t), '[]'::jsonb)
  );
end
$$;

-- ---------------------------------------------------------------- 5. permissions

revoke all on function public._client_net()                                     from public, anon, authenticated;
revoke all on function public._extra_idents(text[])                             from public, anon, authenticated;
revoke all on function public._trial_blocker(uuid, text)                        from public, anon, authenticated;
revoke all on function public._trial_hold(uuid, text)                           from public, anon, authenticated;
revoke all on function public._hold_message(text)                               from public, anon, authenticated;
revoke all on function public._try_claim(uuid, text)                            from public, anon, authenticated;
revoke all on function public._claim_if_needed(uuid, text)                      from public, anon, authenticated;
revoke all on function public._device_status(uuid, text)                        from public, anon, authenticated;
revoke all on function public._admin_rows()                                     from public, anon, authenticated;
revoke all on function public.device_owner_hint(text, text, text, text[])       from public;
revoke all on function public.register_device(text, text, text, text, text, text[], jsonb) from public, anon;
revoke all on function public.get_status(text)                                  from public, anon;
revoke all on function public.consume_use(text, text, text, integer)            from public, anon;
revoke all on function public.admin_list_accounts(text, integer, text)          from public, anon;

grant execute on function public.device_owner_hint(text, text, text, text[])    to anon, authenticated;
grant execute on function public.register_device(text, text, text, text, text, text[], jsonb) to authenticated;
grant execute on function public.get_status(text)                               to authenticated;
grant execute on function public.consume_use(text, text, text, integer)         to authenticated;
grant execute on function public.admin_list_accounts(text, integer, text)       to authenticated;
