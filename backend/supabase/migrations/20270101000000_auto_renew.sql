-- Swift Cipher auto-renew: Premium renews by itself with the card the customer paid with.
--
--   * At checkout the app shows "Renew automatically every 30 days with my card" (ticked by default).
--     When the customer pays BY CARD with that ticked, Flutterwave gives us a card token (never the card
--     number). It is kept in public.saved_cards, which no app can read.
--   * Shortly before Premium ends (renew_config.lead_minutes, default 60), the auto-renew Edge Function
--     charges that token for the current price (public.prices) and adds 30 days. A database timer
--     (pg_cron, every 15 minutes) wakes the function; the apps also ask for it when Premium is about to end.
--   * Not enough money on the card: it tries again every renew_config.retry_hours (default 24), up to
--     renew_config.max_failures times (default 15). Any successful payment resets this.
--   * The customer can turn auto-renew off at any time in the app; that deletes the saved card.
--   * Bank transfer and USSD payments give no card token, so they don't renew automatically.
--   * Payments made with older apps (which didn't show the auto-renew choice) never renew.
--
-- Plans: the customer picks 1, 3, 6 or 12 months. Price = the monthly price (public.prices) x months,
-- so changing the monthly price changes every plan. 1 month = 30 days, 3 = 90, 6 = 180, 1 year = 365.
-- Auto-renew renews the same plan (a yearly plan renews yearly). Older apps always buy 1 month.

-- ---------------------------------------------------------------- 1. tables

alter table public.payments add column if not exists kind       text    not null default 'checkout'; -- 'checkout' | 'renewal'
alter table public.payments add column if not exists country    text;                                -- the customer's country (for the card charge)
alter table public.payments add column if not exists auto_renew boolean not null default false;      -- customer chose auto-renew at checkout
alter table public.payments add column if not exists months     integer not null default 1;          -- plan length: 1, 3, 6 or 12
do $$ begin
  alter table public.payments add constraint payments_months_ok check (months in (1, 3, 6, 12));
exception when duplicate_object then null;
end $$;

create table if not exists public.saved_cards (
  user_id        uuid primary key references public.accounts(user_id) on delete cascade,
  token          text not null,                  -- Flutterwave card token (useless without our secret key)
  email          text not null,                  -- Flutterwave ties the token to this email
  currency       text not null,
  country        text not null,
  live           boolean not null default true,  -- Live-mode token (Test-mode tokens only work with Test keys)
  brand          text,
  last4          text,
  expiry         text,
  failures       integer not null default 0,     -- failed renewals in a row
  last_result    text,
  last_try_at    timestamptz,
  next_try_at    timestamptz,                    -- not before this
  stopped_reason text,                           -- set = auto-renew paused (shown to the customer)
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
alter table public.saved_cards add column if not exists months integer not null default 1;  -- plan to renew
alter table public.saved_cards enable row level security;
revoke all on public.saved_cards from public, anon, authenticated;

-- ---------------------------------------------------------------- 1b. plan lengths

create or replace function public._plan_days(p_months integer)
returns integer language sql immutable as $$
  select case when p_months = 12 then 365 else 30 * greatest(coalesce(p_months, 1), 1) end
$$;

-- Same checks as before; now adds the plan's length (30 / 90 / 180 / 365 days) instead of always 30.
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

  -- The plan's length from now, or added on top of time still remaining.
  update public.accounts
     set sub_expires_at = greatest(coalesce(sub_expires_at, now()), now())
                          + make_interval(days => public._plan_days(v_pay.months))
   where user_id = v_pay.user_id;
  return 'ok';
end
$$;

create table if not exists public.renew_config (
  id            boolean primary key default true check (id),
  enabled       boolean not null default true,
  function_url  text,                            -- https://<project>.supabase.co/functions/v1/auto-renew
  run_key       text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  lead_minutes  integer not null default 60,     -- renew this long before Premium ends
  retry_hours   integer not null default 24,     -- after a decline, try again this much later
  max_failures  integer not null default 15,     -- then pause auto-renew
  lapse_days    integer not null default 45      -- Premium ended longer ago than this: don't charge any more
);
insert into public.renew_config (id) values (true) on conflict (id) do nothing;
alter table public.renew_config enable row level security;
revoke all on public.renew_config from public, anon, authenticated;

-- ---------------------------------------------------------------- 2. what the apps see

create or replace function public._renew_status(p_uid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'auto_renew_supported', true,
    'auto_renew',    c.user_id is not null and c.stopped_reason is null,
    'renew_card',    case when c.user_id is null then null
                          else trim(coalesce(initcap(nullif(c.brand, '')), 'Card') || ' •••• ' || coalesce(c.last4, '')) end,
    'renew_problem', case when c.stopped_reason is not null then c.stopped_reason
                          when c.failures > 0 then c.last_result end,
    'renew_paused',  c.stopped_reason is not null,
    'renew_months',  c.months,
    'plans',         jsonb_build_array(1, 3, 6, 12))   -- plan lengths this server sells (months)
  from (select 1) x left join public.saved_cards c on c.user_id = p_uid
$$;

-- Same as before, plus the auto-renew fields.
create or replace function public._device_status(p_uid uuid, p_device_id text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_s    jsonb := public._status(p_uid) || public._renew_status(p_uid);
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

-- The customer turns auto-renew off (deletes the saved card) or back on (only if a card is saved).
create or replace function public.set_auto_renew(p_device_id text, p_on boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if not exists (select 1 from public.devices where device_id = p_device_id and user_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'device_not_registered');
  end if;
  if coalesce(p_on, false) then
    if not exists (select 1 from public.saved_cards where user_id = v_uid) then
      return jsonb_build_object('ok', false, 'error', 'no_card',
        'message', 'Pay once by card with "Renew automatically" ticked to turn auto-renew on.')
        || public._device_status(v_uid, p_device_id);
    end if;
    update public.saved_cards
       set stopped_reason = null, failures = 0, next_try_at = null, last_result = 'turned on', updated_at = now()
     where user_id = v_uid;
  else
    delete from public.saved_cards where user_id = v_uid;
  end if;
  return jsonb_build_object('ok', true) || public._device_status(v_uid, p_device_id);
end
$$;

-- ---------------------------------------------------------------- 3. server only (Edge Functions)

-- Credits a verified payment (apply_payment) and, for a card payment the customer chose to auto-renew,
-- saves the card token in the same transaction. p_card: { token, email, brand, last4, expiry } or null.
create or replace function public.apply_payment_card(
  p_tx_ref text, p_flw_tx_id bigint, p_amount numeric, p_currency text, p_card jsonb default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_r   text;
  v_pay public.payments%rowtype;
begin
  v_r := public.apply_payment(p_tx_ref, p_flw_tx_id, p_amount, p_currency);
  if v_r <> 'ok' then return v_r; end if;
  select * into v_pay from public.payments where tx_ref = p_tx_ref;

  -- Any successful payment clears earlier renewal problems.
  update public.saved_cards
     set failures = 0, next_try_at = null, stopped_reason = null,
         last_result = case when v_pay.kind = 'renewal' then 'renewed' else 'paid' end, updated_at = now()
   where user_id = v_pay.user_id;

  if v_pay.auto_renew and length(coalesce(p_card ->> 'token', '')) >= 10
     -- A renewal only refreshes a card that is still saved (the customer may have turned it off meanwhile).
     and (v_pay.kind <> 'renewal' or exists (select 1 from public.saved_cards where user_id = v_pay.user_id)) then
    insert into public.saved_cards (user_id, months, token, email, currency, country, live, brand, last4, expiry, last_result)
    values (v_pay.user_id, coalesce(v_pay.months, 1), p_card ->> 'token',
            lower(coalesce(nullif(p_card ->> 'email', ''), (select email from public.accounts where user_id = v_pay.user_id))),
            v_pay.currency,
            coalesce(nullif(upper(v_pay.country), ''), case when v_pay.currency = 'NGN' then 'NG' else 'US' end),
            coalesce(v_pay.live, true),
            left(p_card ->> 'brand', 30), left(p_card ->> 'last4', 4), left(p_card ->> 'expiry', 10), 'saved')
    on conflict (user_id) do update
       set token = excluded.token, email = excluded.email, currency = excluded.currency, country = excluded.country,
           months = excluded.months,
           live = excluded.live, brand = coalesce(excluded.brand, public.saved_cards.brand),
           last4 = coalesce(excluded.last4, public.saved_cards.last4),
           expiry = coalesce(excluded.expiry, public.saved_cards.expiry),
           failures = 0, next_try_at = null, stopped_reason = null, updated_at = now();
  end if;
  return v_r;
end
$$;

-- The auto-renew function's key (sent by the database timer).
create or replace function public.renew_key_ok(p_key text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.renew_config
                  where id and enabled and length(coalesce(p_key, '')) >= 32 and run_key = p_key)
$$;

-- Picks the accounts due for renewal, records a pending 'renewal' payment for each and returns what
-- the function needs to charge the card. Never two charges at once for one account: an account with an
-- unanswered renewal is skipped until that one is settled.
create or replace function public.renew_claim(p_live boolean, p_user uuid default null, p_limit integer default 10)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_cfg    public.renew_config%rowtype;
  v_out    jsonb := '[]'::jsonb;
  r        record;
  v_ref    text;
  v_amount numeric;
begin
  select * into v_cfg from public.renew_config where id;
  if not found or not v_cfg.enabled then return v_out; end if;
  for r in
    select c.user_id, c.token, c.email, c.currency, c.country, c.months, a.sub_expires_at
      from public.saved_cards c join public.accounts a on a.user_id = c.user_id
     where c.stopped_reason is null
       and c.live = coalesce(p_live, true)
       and (p_user is null or c.user_id = p_user)
       and not a.suspended and not a.unlimited and not public._is_admin(a.user_id)
       and a.sub_expires_at is not null
       and a.sub_expires_at <= now() + make_interval(mins => v_cfg.lead_minutes)
       and (c.next_try_at is null or c.next_try_at <= now())
       and not exists (select 1 from public.payments p
                        where p.user_id = c.user_id and p.kind = 'renewal' and p.status = 'pending')
     order by a.sub_expires_at
     limit greatest(1, least(coalesce(p_limit, 10), 100))
     for update of c skip locked
  loop
    if r.sub_expires_at < now() - make_interval(days => v_cfg.lapse_days) then
      update public.saved_cards
         set stopped_reason = 'Auto-renew paused because Premium ended a long time ago. Pay in the app to start again.',
             updated_at = now()
       where user_id = r.user_id;
      continue;
    end if;
    -- Same plan as before, at today's monthly price x months.
    select round(amount * coalesce(r.months, 1), 2) into v_amount from public.prices where currency = r.currency;
    if v_amount is null then continue; end if;
    v_ref := 'SC-' || gen_random_uuid()::text;
    insert into public.payments (tx_ref, user_id, amount, currency, live, kind, country, auto_renew, months)
    values (v_ref, r.user_id, v_amount, r.currency, coalesce(p_live, true), 'renewal', r.country, true, coalesce(r.months, 1));
    update public.saved_cards set last_try_at = now(), updated_at = now() where user_id = r.user_id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'tx_ref', v_ref, 'token', r.token, 'email', r.email, 'currency', r.currency,
      'country', r.country, 'amount', v_amount, 'months', coalesce(r.months, 1)));
  end loop;
  return v_out;
end
$$;

-- Renewals still waiting for an answer from Flutterwave (the function settles them by reference).
create or replace function public.renew_open(p_user uuid default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'tx_ref', p.tx_ref, 'age_s', extract(epoch from now() - p.created_at)::integer)), '[]'::jsonb)
    from public.payments p
   where p.kind = 'renewal' and p.status = 'pending'
     and p.created_at < now() - interval '2 minutes'
     and (p_user is null or p.user_id = p_user)
$$;

-- A renewal that failed: try again later, or pause auto-renew (p_hard, or too many failures).
-- If Flutterwave later says it did succeed after all, apply_payment still credits it.
create or replace function public.renew_result(p_tx_ref text, p_result text, p_hard boolean default false)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_cfg public.renew_config%rowtype;
  v_pay public.payments%rowtype;
begin
  select * into v_cfg from public.renew_config where id;
  select * into v_pay from public.payments where tx_ref = p_tx_ref and kind = 'renewal' for update;
  if not found or v_pay.status <> 'pending' then return 'ignored'; end if;
  update public.payments set status = 'failed' where tx_ref = p_tx_ref;
  update public.saved_cards
     set failures    = failures + 1,
         last_result = left(p_result, 300),
         next_try_at = now() + make_interval(hours => coalesce(v_cfg.retry_hours, 24)),
         stopped_reason = case when coalesce(p_hard, false) or failures + 1 >= coalesce(v_cfg.max_failures, 15)
                               then left(p_result, 300) end,
         updated_at  = now()
   where user_id = v_pay.user_id;
  return 'recorded';
end
$$;

-- Called by the database timer: wakes the auto-renew function, only when something is due.
create or replace function public._renew_tick()
returns void language plpgsql security definer set search_path = public as $$
declare c public.renew_config%rowtype;
begin
  select * into c from public.renew_config where id;
  if not found or not c.enabled or c.function_url is null then return; end if;
  if not exists (select 1 from public.saved_cards s join public.accounts a on a.user_id = s.user_id
                  where s.stopped_reason is null
                    and a.sub_expires_at <= now() + make_interval(mins => c.lead_minutes)
                    and (s.next_try_at is null or s.next_try_at <= now()))
     and not exists (select 1 from public.payments p where p.kind = 'renewal' and p.status = 'pending') then
    return;
  end if;
  perform net.http_post(
    url := c.function_url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-renew-key', c.run_key),
    timeout_milliseconds := 60000);
end
$$;

-- ---------------------------------------------------------------- 4. admin: payments tab

create or replace function public.admin_list_payments(p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_timer boolean := false;
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  begin
    if to_regclass('cron.job') is not null then
      execute 'select exists (select 1 from cron.job where jobname = ''swift-cipher-auto-renew'' and active)' into v_timer;
    end if;
  exception when others then v_timer := false;
  end;
  return jsonb_build_object(
    'ok', true,
    'server_time', now(),
    'payments', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at desc)
        from (select p.tx_ref, a.email, p.amount, p.currency, p.status, p.live, p.created_at, p.paid_at, p.kind, p.months
                from public.payments p left join public.accounts a on a.user_id = p.user_id
               order by p.created_at desc
               limit greatest(1, least(coalesce(p_limit, 100), 500))) t), '[]'::jsonb),
    'last_webhook', (select to_jsonb(e) - 'id' from public.payment_events e where e.source = 'webhook' order by e.at desc limit 1),
    'events', coalesce((
      select jsonb_agg(to_jsonb(e) - 'id' order by e.at desc)
        from (select * from public.payment_events order by at desc limit 20) e), '[]'::jsonb),
    'auto_renew', jsonb_build_object(
      'timer',      v_timer,
      'url_set',    (select function_url is not null from public.renew_config where id),
      'cards',      (select count(*) from public.saved_cards where stopped_reason is null),
      'paused',     (select count(*) from public.saved_cards where stopped_reason is not null),
      'renewed_30d', (select count(*) from public.payments where kind = 'renewal' and status = 'paid'
                        and paid_at > now() - interval '30 days'))
  );
end
$$;

-- ---------------------------------------------------------------- 5. permissions

revoke all on function public._plan_days(integer)                                    from public, anon, authenticated;
revoke all on function public.apply_payment(text, bigint, numeric, text)             from public, anon, authenticated;
grant execute on function public.apply_payment(text, bigint, numeric, text)          to service_role;
revoke all on function public._renew_status(uuid)                                    from public, anon, authenticated;
revoke all on function public._device_status(uuid, text)                             from public, anon, authenticated;
revoke all on function public.set_auto_renew(text, boolean)                          from public, anon;
revoke all on function public.apply_payment_card(text, bigint, numeric, text, jsonb) from public, anon, authenticated;
revoke all on function public.renew_key_ok(text)                                     from public, anon, authenticated;
revoke all on function public.renew_claim(boolean, uuid, integer)                    from public, anon, authenticated;
revoke all on function public.renew_open(uuid)                                       from public, anon, authenticated;
revoke all on function public.renew_result(text, text, boolean)                      from public, anon, authenticated;
revoke all on function public._renew_tick()                                          from public, anon, authenticated;
revoke all on function public.admin_list_payments(integer)                           from public, anon;

grant execute on function public.set_auto_renew(text, boolean)                          to authenticated;
grant execute on function public.admin_list_payments(integer)                           to authenticated;
grant execute on function public.apply_payment_card(text, bigint, numeric, text, jsonb) to service_role;
grant execute on function public.renew_key_ok(text)                                     to service_role;
grant execute on function public.renew_claim(boolean, uuid, integer)                    to service_role;
grant execute on function public.renew_open(uuid)                                       to service_role;
grant execute on function public.renew_result(text, text, boolean)                      to service_role;

-- ---------------------------------------------------------------- 6. the timer (every 15 minutes)
-- Needs the pg_cron and pg_net extensions (both on Supabase). If they can't be turned on here, the
-- rest still works: the apps ask for the renewal themselves when Premium is about to end.
do $$
begin
  begin
    create extension if not exists pg_net with schema extensions;
  exception when others then
    begin
      create extension if not exists pg_net;
    exception when others then raise notice 'pg_net not available: %', sqlerrm;
    end;
  end;
  begin
    create extension if not exists pg_cron;
  exception when others then
    begin
      create extension if not exists pg_cron with schema pg_catalog;
    exception when others then raise notice 'pg_cron not available: %', sqlerrm;
    end;
  end;
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('swift-cipher-auto-renew', '*/15 * * * *', 'select public._renew_tick()');
  end if;
exception when others then
  raise notice 'auto-renew timer not set: %', sqlerrm;
end
$$;
