-- Swift Cipher: closing loopholes in the free trial and subscription
--
--  1. Hardware ID. Devices are also identified by a hardware ID that survives reinstalling Windows
--     or factory-resetting a phone (Windows: the motherboard's SMBIOS UUID; Android: the Widevine
--     DRM ID). A device matching ANY of machine ID, MAC address or hardware ID belongs to its first
--     account. Another email on it is refused and told the free downloads were already used.
--  2. Playlists. Each video in a playlist counts as one download. A playlist can't be used to get
--     many videos for one free download.
--  3. Refunds. Failed or cancelled free downloads are given back, but at most 3 per account in total,
--     so a tampered app can't keep claiming refunds for downloads that actually finished.
--  4. Account sharing. At most 3 devices per account (an admin can release them), so one paid
--     account can't be passed around to many computers.
--
-- Run after 20261223000000_licensing.sql and 20261223010000_admin.sql.

alter table public.devices   add column if not exists hw_hash text;
create index if not exists devices_hw_hash_idx on public.devices(hw_hash) where hw_hash is not null;
alter table public.accounts  add column if not exists free_refunds integer not null default 0 check (free_refunds >= 0);
alter table public.usage_log add column if not exists units integer not null default 1 check (units >= 1);

-- New signatures below replace the old ones (dropping avoids ambiguous overloads).
drop function if exists public.device_owner_hint(text, text);
drop function if exists public.register_device(text, text, text, text);
drop function if exists public.consume_use(text, text, text);

-- ---------------------------------------------------------------- helpers

-- The account that owns a device, matched by machine ID first, then MAC, then hardware ID.
create or replace function public._device_owner(p_device_id text, p_mac_hash text, p_hw_hash text)
returns uuid language sql stable security definer set search_path = public as $$
  select d.user_id
    from public.devices d
   where d.device_id = p_device_id
      or (p_mac_hash is not null and d.mac_hash = p_mac_hash)
      or (p_hw_hash  is not null and d.hw_hash  = p_hw_hash)
   order by (d.device_id = p_device_id) desc,
            (p_mac_hash is not null and d.mac_hash = p_mac_hash) desc,
            d.created_at
   limit 1
$$;

create or replace function public._device_taken(p_owner uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'ok', false,
    'error', 'device_taken',
    'registered_email', public._mask_email(a.email),
    'free_used', a.free_used)
  from public.accounts a where a.user_id = p_owner
$$;

-- ---------------------------------------------------------------- device registration

create or replace function public.device_owner_hint(p_device_id text, p_mac_hash text default null, p_hw_hash text default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('registered', true, 'email', public._mask_email(a.email), 'free_used', a.free_used)
       from public.accounts a
      where a.user_id = public._device_owner(p_device_id, p_mac_hash, p_hw_hash)),
    jsonb_build_object('registered', false)
  )
$$;

create or replace function public.register_device(
  p_device_id text, p_mac_hash text default null, p_hw_hash text default null,
  p_platform text default 'windows', p_label text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_email   text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_owner   uuid;
  v_matched text;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if length(coalesce(p_device_id, '')) < 32 then raise exception 'invalid device id'; end if;

  insert into public.accounts (user_id, email) values (v_uid, v_email)
  on conflict (user_id) do nothing;

  -- Serialise registrations so two sign-ins at the same moment can't both claim a device.
  perform pg_advisory_xact_lock(hashtext('swiftcipher-register'));

  v_owner := public._device_owner(p_device_id, p_mac_hash, p_hw_hash);
  if v_owner is not null and v_owner <> v_uid then
    return public._device_taken(v_owner);
  end if;

  if exists (select 1 from public.devices where device_id = p_device_id) then
    update public.devices
       set last_seen = now(),
           mac_hash  = coalesce(p_mac_hash, mac_hash),
           hw_hash   = coalesce(p_hw_hash, hw_hash),
           label     = coalesce(p_label, label)
     where device_id = p_device_id;
  elsif v_owner = v_uid then
    -- Same physical device with a new machine ID (e.g. Windows reinstalled): update its record.
    select device_id into v_matched from public.devices
     where user_id = v_uid
       and ((p_mac_hash is not null and mac_hash = p_mac_hash) or (p_hw_hash is not null and hw_hash = p_hw_hash))
     order by created_at limit 1;
    update public.devices
       set device_id = p_device_id, last_seen = now(),
           mac_hash = coalesce(p_mac_hash, mac_hash), hw_hash = coalesce(p_hw_hash, hw_hash),
           label = coalesce(p_label, label)
     where device_id = v_matched;
  else
    if (select count(*) from public.devices where user_id = v_uid) >= 3 then
      return jsonb_build_object('ok', false, 'error', 'too_many_devices',
        'message', 'This account is already used on 3 devices. Contact support to move it to this device.');
    end if;
    insert into public.devices (device_id, mac_hash, hw_hash, user_id, platform, label)
    values (p_device_id, p_mac_hash, p_hw_hash, v_uid, coalesce(p_platform, 'windows'), p_label);
  end if;

  return jsonb_build_object('ok', true) || public._status(v_uid);
end
$$;

-- ---------------------------------------------------------------- downloads

-- p_units: how many videos this download contains (1, or the number of playlist items).
create or replace function public.consume_use(
  p_device_id text, p_kind text default null, p_url text default null, p_units integer default 1)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_acc   public.accounts%rowtype;
  v_units integer := coalesce(p_units, 1);
  v_free  boolean;
  v_id    bigint;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if v_units < 1 or v_units > 5000 then raise exception 'invalid units'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;

  select * into v_acc from public.accounts where user_id = v_uid for update;

  if public._is_admin(v_uid) or public._premium(v_acc) then
    v_free := false;
  elsif v_acc.free_used + v_units <= 7 then
    v_free := true;
    update public.accounts set free_used = free_used + v_units where user_id = v_uid;
  elsif v_acc.free_used < 7 then
    return jsonb_build_object('ok', false, 'error', 'not_enough_free',
      'message', format('This has %s videos but you have %s free download(s) left. Go Premium to download it all.',
                        v_units, 7 - v_acc.free_used)) || public._status(v_uid);
  else
    return jsonb_build_object('ok', false, 'error', 'limit_reached') || public._status(v_uid);
  end if;

  insert into public.usage_log (user_id, device_id, kind, url, was_free, units)
  values (v_uid, p_device_id, p_kind, left(p_url, 500), v_free, v_units)
  returning id into v_id;

  update public.devices set last_seen = now() where device_id = p_device_id;
  return jsonb_build_object('ok', true, 'use_id', v_id, 'units', v_units) || public._status(v_uid);
end
$$;

-- Gives free downloads back when a download failed or was cancelled. At most 3 in an account's
-- lifetime, only within 6 hours, and only once per use.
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
  if not v_use.was_free then return jsonb_build_object('ok', true, 'refunded', 0) || public._status(v_uid); end if;

  v_back := least(v_use.units, greatest(3 - v_acc.free_refunds, 0));
  if v_back > 0 then
    update public.accounts
       set free_used = greatest(free_used - v_back, 0), free_refunds = free_refunds + v_back
     where user_id = v_uid;
  end if;
  return jsonb_build_object('ok', true, 'refunded', v_back) || public._status(v_uid);
end
$$;

-- ---------------------------------------------------------------- admin: add "release devices"

create or replace function public.admin_update_account(p_email text, p_action text, p_days integer default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_admin text;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_acc   public.accounts%rowtype;
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  select lower(email) into v_admin from auth.users where id = v_uid;

  select * into v_acc from public.accounts where email = v_email for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_account',
      'message', v_email || ' has not signed in to Swift Cipher yet. Ask them to sign in once, then try again.');
  end if;

  case p_action
    when 'grant_days' then
      if p_days is null or p_days < 1 or p_days > 3650 then
        return jsonb_build_object('ok', false, 'error', 'bad_days', 'message', 'Days must be between 1 and 3650.');
      end if;
      update public.accounts
         set sub_expires_at = greatest(coalesce(sub_expires_at, now()), now()) + make_interval(days => p_days)
       where user_id = v_acc.user_id;
    when 'unlimited_on'    then update public.accounts set unlimited = true  where user_id = v_acc.user_id;
    when 'unlimited_off'   then update public.accounts set unlimited = false where user_id = v_acc.user_id;
    when 'stop'            then update public.accounts set suspended = true  where user_id = v_acc.user_id;
    when 'resume'          then update public.accounts set suspended = false where user_id = v_acc.user_id;
    when 'release_devices' then delete from public.devices where user_id = v_acc.user_id;
    else
      return jsonb_build_object('ok', false, 'error', 'bad_action', 'message', 'Unknown action.');
  end case;

  insert into public.admin_actions (admin_email, target_email, action, days)
  values (v_admin, v_email, p_action, case when p_action = 'grant_days' then p_days end);

  return jsonb_build_object('ok', true) || public._status(v_acc.user_id);
end
$$;

-- ---------------------------------------------------------------- permissions

revoke all on function public._device_owner(text, text, text)                       from public, anon, authenticated;
revoke all on function public._device_taken(uuid)                                   from public, anon, authenticated;
revoke all on function public.device_owner_hint(text, text, text)                   from public;
revoke all on function public.register_device(text, text, text, text, text)         from public, anon;
revoke all on function public.consume_use(text, text, text, integer)                from public, anon;
revoke all on function public.refund_use(bigint)                                    from public, anon;
revoke all on function public.admin_update_account(text, text, integer)             from public, anon;

grant execute on function public.device_owner_hint(text, text, text)                to anon, authenticated;
grant execute on function public.register_device(text, text, text, text, text)      to authenticated;
grant execute on function public.consume_use(text, text, text, integer)             to authenticated;
grant execute on function public.refund_use(bigint)                                 to authenticated;
grant execute on function public.admin_update_account(text, text, integer)          to authenticated;
