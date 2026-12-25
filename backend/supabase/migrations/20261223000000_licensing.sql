-- Swift Cipher licensing
--   * Every account gets 7 free downloads, then needs a subscription per 30 days:
--     ₦1,499 in Nigeria, US$1.07 everywhere else (prices live in public.prices).
--   * A device (Windows machine ID / MAC, Android device ID) belongs to ONE account forever:
--     signing in on it with a different email is refused and the owner's email is hinted.
--   * Tables are locked down with RLS and no policies: the apps can only go through the
--     functions below, which check auth.uid() themselves.

create table if not exists public.accounts (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  email          text not null,
  free_used      integer not null default 0 check (free_used >= 0),
  sub_expires_at timestamptz,
  created_at     timestamptz not null default now()
);

create table if not exists public.devices (
  device_id  text primary key,                 -- sha256 fingerprint from the app
  mac_hash   text,                             -- sha256 of the MAC address (Windows only)
  user_id    uuid not null references public.accounts(user_id) on delete cascade,
  platform   text not null,                    -- 'windows' | 'android'
  label      text,
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now()
);
create index if not exists devices_mac_hash_idx on public.devices(mac_hash) where mac_hash is not null;
create index if not exists devices_user_idx on public.devices(user_id);

create table if not exists public.usage_log (
  id         bigserial primary key,
  user_id    uuid not null references public.accounts(user_id) on delete cascade,
  device_id  text not null,
  kind       text,
  url        text,
  was_free   boolean not null,
  refunded   boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists usage_log_user_idx on public.usage_log(user_id, created_at desc);

create table if not exists public.payments (
  tx_ref     text primary key,                 -- our reference, sent to Flutterwave
  user_id    uuid not null references public.accounts(user_id) on delete cascade,
  amount     numeric(12,2) not null,
  currency   text not null default 'NGN',
  status     text not null default 'pending',  -- 'pending' | 'paid'
  flw_tx_id  bigint unique,                    -- Flutterwave transaction id (prevents double credit)
  created_at timestamptz not null default now(),
  paid_at    timestamptz
);

-- Monthly price per currency. Change a price here (SQL Editor) — no app update needed.
create table if not exists public.prices (
  currency text primary key,                   -- 'NGN', 'USD'
  amount   numeric(12,2) not null check (amount > 0)
);
insert into public.prices (currency, amount) values ('NGN', 1499), ('USD', 1.07)
on conflict (currency) do nothing;

alter table public.prices    enable row level security;
alter table public.accounts  enable row level security;
alter table public.devices   enable row level security;
alter table public.usage_log enable row level security;
alter table public.payments  enable row level security;

-- ---------------------------------------------------------------- helpers

create or replace function public._mask_email(e text)
returns text language sql immutable as $$
  select case
    when position('@' in coalesce(e, '')) > 1
      then left(split_part(e, '@', 1), 1) || '***@' || split_part(e, '@', 2)
    else '***'
  end
$$;

create or replace function public._status(p_uid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'email',          a.email,
    'free_limit',     7,
    'free_used',      a.free_used,
    'free_left',      greatest(7 - a.free_used, 0),
    'subscribed',     coalesce(a.sub_expires_at > now(), false),
    'sub_expires_at', a.sub_expires_at,
    'prices',         (select jsonb_object_agg(currency, amount) from public.prices)
  )
  from public.accounts a
  where a.user_id = p_uid
$$;

-- ---------------------------------------------------------------- app-facing functions

-- Before sign-in: is this device already registered? Returns a masked email only.
create or replace function public.device_owner_hint(p_device_id text, p_mac_hash text default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('registered', true, 'email', public._mask_email(a.email))
       from public.devices d join public.accounts a on a.user_id = d.user_id
      where d.device_id = p_device_id
         or (p_mac_hash is not null and d.mac_hash = p_mac_hash)
      order by (d.device_id = p_device_id) desc
      limit 1),
    jsonb_build_object('registered', false)
  )
$$;

-- After sign-in: bind this device to the signed-in account (or refuse if it belongs to another).
create or replace function public.register_device(
  p_device_id text, p_mac_hash text default null, p_platform text default 'windows', p_label text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_owner uuid;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if length(coalesce(p_device_id, '')) < 32 then raise exception 'invalid device id'; end if;

  insert into public.accounts (user_id, email) values (v_uid, v_email)
  on conflict (user_id) do nothing;

  select d.user_id into v_owner
    from public.devices d
   where d.device_id = p_device_id
      or (p_mac_hash is not null and d.mac_hash = p_mac_hash)
   order by (d.device_id = p_device_id) desc
   limit 1;

  if v_owner is not null and v_owner <> v_uid then
    return jsonb_build_object(
      'ok', false,
      'error', 'device_taken',
      'registered_email', (select public._mask_email(email) from public.accounts where user_id = v_owner));
  end if;

  insert into public.devices (device_id, mac_hash, user_id, platform, label)
  values (p_device_id, p_mac_hash, v_uid, coalesce(p_platform, 'windows'), p_label)
  on conflict (device_id) do update
    set last_seen = now(),
        mac_hash  = coalesce(excluded.mac_hash, public.devices.mac_hash),
        label     = coalesce(excluded.label, public.devices.label);

  return jsonb_build_object('ok', true) || public._status(v_uid);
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
  return jsonb_build_object('ok', true) || public._status(v_uid);
end
$$;

-- Called right before a download starts. Uses a free download or checks the subscription.
create or replace function public.consume_use(p_device_id text, p_kind text default null, p_url text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_acc  public.accounts%rowtype;
  v_free boolean;
  v_id   bigint;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;

  select * into v_acc from public.accounts where user_id = v_uid for update;

  if v_acc.sub_expires_at is not null and v_acc.sub_expires_at > now() then
    v_free := false;
  elsif v_acc.free_used < 7 then
    v_free := true;
    update public.accounts set free_used = free_used + 1 where user_id = v_uid;
  else
    return jsonb_build_object('ok', false, 'error', 'limit_reached') || public._status(v_uid);
  end if;

  insert into public.usage_log (user_id, device_id, kind, url, was_free)
  values (v_uid, p_device_id, p_kind, left(p_url, 500), v_free)
  returning id into v_id;

  update public.devices set last_seen = now() where device_id = p_device_id;
  return jsonb_build_object('ok', true, 'use_id', v_id) || public._status(v_uid);
end
$$;

-- Gives a free download back when it failed or was cancelled.
-- Limited to 3 refunds per 24 hours and to uses from the last 6 hours, to limit abuse.
create or replace function public.refund_use(p_use_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_free boolean;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if (select count(*) from public.usage_log
       where user_id = v_uid and refunded and created_at > now() - interval '24 hours') >= 3 then
    return jsonb_build_object('ok', false, 'error', 'refund_limit') || public._status(v_uid);
  end if;

  update public.usage_log set refunded = true
   where id = p_use_id and user_id = v_uid and not refunded
     and created_at > now() - interval '6 hours'
  returning was_free into v_free;

  if found and v_free then
    update public.accounts set free_used = greatest(free_used - 1, 0) where user_id = v_uid;
  end if;
  return jsonb_build_object('ok', found) || public._status(v_uid);
end
$$;

-- Server only (Edge Functions with the service role): credit a verified Flutterwave payment.
create or replace function public.apply_payment(p_tx_ref text, p_flw_tx_id bigint, p_amount numeric, p_currency text)
returns text language plpgsql security definer set search_path = public as $$
declare v_pay public.payments%rowtype;
begin
  select * into v_pay from public.payments where tx_ref = p_tx_ref for update;
  if not found then return 'unknown_tx_ref'; end if;
  if v_pay.status = 'paid' then return 'already_applied'; end if;
  -- Must be paid in the currency the checkout was created in, and in full.
  if upper(p_currency) <> v_pay.currency then return 'wrong_currency'; end if;
  if p_amount < v_pay.amount then return 'underpaid'; end if;

  update public.payments
     set status = 'paid', flw_tx_id = p_flw_tx_id, paid_at = now()
   where tx_ref = p_tx_ref;

  -- 30 days from now, or added on top of time still remaining.
  update public.accounts
     set sub_expires_at = greatest(coalesce(sub_expires_at, now()), now()) + interval '30 days'
   where user_id = v_pay.user_id;
  return 'ok';
end
$$;

-- ---------------------------------------------------------------- permissions
-- Supabase grants EXECUTE on new functions to anon/authenticated by default; tighten that.

revoke all on function public._mask_email(text)                              from public, anon, authenticated;
revoke all on function public._status(uuid)                                  from public, anon, authenticated;
revoke all on function public.apply_payment(text, bigint, numeric, text)     from public, anon, authenticated;
revoke all on function public.device_owner_hint(text, text)                  from public;
revoke all on function public.register_device(text, text, text, text)        from public, anon;
revoke all on function public.get_status(text)                               from public, anon;
revoke all on function public.consume_use(text, text, text)                  from public, anon;
revoke all on function public.refund_use(bigint)                             from public, anon;

grant execute on function public.device_owner_hint(text, text)               to anon, authenticated;
grant execute on function public.register_device(text, text, text, text)     to authenticated;
grant execute on function public.get_status(text)                            to authenticated;
grant execute on function public.consume_use(text, text, text)               to authenticated;
grant execute on function public.refund_use(bigint)                          to authenticated;
grant execute on function public.apply_payment(text, bigint, numeric, text)  to service_role;
grant select on public.prices to service_role;
