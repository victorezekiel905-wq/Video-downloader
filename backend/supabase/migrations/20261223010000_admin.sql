-- Swift Cipher admin controls
--   * Admins (public.admins, by email) download without limits and never need to subscribe.
--   * Admins can, for any account: give Premium days, turn Unlimited on/off (free for good),
--     stop Premium (paused, days kept) and continue it again. Every action is logged.
--   * Automatic rules (checked by the server on every download, to the second):
--       Premium works only while  not stopped  AND  (unlimited OR sub_expires_at > now()).
--       When the time runs out it stops by itself; a payment adds 30 days and it starts again at once.

create table if not exists public.admins (
  email      text primary key check (email = lower(email)),
  added_at   timestamptz not null default now()
);

-- The super admin is NOT stored in this public repository. Add it privately in the Supabase SQL Editor
-- (the owner's all-in-one setup file kept outside the repo already does this):
--   insert into public.admins (email) values ('your-admin-email@example.com') on conflict (email) do nothing;

alter table public.accounts add column if not exists unlimited boolean not null default false;
alter table public.accounts add column if not exists suspended boolean not null default false;

create table if not exists public.admin_actions (
  id           bigserial primary key,
  admin_email  text not null,
  target_email text not null,
  action       text not null,
  days         integer,
  created_at   timestamptz not null default now()
);

alter table public.admins        enable row level security;
alter table public.admin_actions enable row level security;

-- ---------------------------------------------------------------- helpers

create or replace function public._is_admin(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.admins ad
      join auth.users u on lower(u.email) = ad.email
     where u.id = p_uid)
$$;

-- Premium right now? (the single rule every check uses)
create or replace function public._premium(a public.accounts)
returns boolean language sql stable as $$
  select not a.suspended and (a.unlimited or coalesce(a.sub_expires_at > now(), false))
$$;

create or replace function public._status(p_uid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'email',          a.email,
    'free_limit',     7,
    'free_used',      a.free_used,
    'free_left',      greatest(7 - a.free_used, 0),
    'is_admin',       public._is_admin(p_uid),
    'unlimited',      a.unlimited,
    'suspended',      a.suspended,
    'subscribed',     public._is_admin(p_uid) or public._premium(a),
    'sub_expires_at', a.sub_expires_at,
    'server_time',    now(),
    'prices',         (select jsonb_object_agg(currency, amount) from public.prices)
  )
  from public.accounts a
  where a.user_id = p_uid
$$;

-- ---------------------------------------------------------------- downloads (replaces the first version)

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

  if public._is_admin(v_uid) or public._premium(v_acc) then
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

-- ---------------------------------------------------------------- admin functions

-- List accounts (newest first), optionally filtered by part of the email.
create or replace function public.admin_list_accounts(p_search text default '', p_limit integer default 200)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  return jsonb_build_object(
    'ok', true,
    'server_time', now(),
    'totals', (select jsonb_build_object(
        'accounts',  count(*),
        'premium',   count(*) filter (where public._premium(a)),
        'unlimited', count(*) filter (where a.unlimited and not a.suspended),
        'stopped',   count(*) filter (where a.suspended))
      from public.accounts a),
    'accounts', coalesce((
      select jsonb_agg(t.acc order by t.acc->>'created_at' desc)
        from (
          select jsonb_build_object(
            'email',          a.email,
            'is_admin',       exists (select 1 from public.admins ad where ad.email = a.email),
            'premium',        public._premium(a),
            'unlimited',      a.unlimited,
            'suspended',      a.suspended,
            'sub_expires_at', a.sub_expires_at,
            'free_used',      a.free_used,
            'devices',        (select count(*) from public.devices d where d.user_id = a.user_id),
            'last_seen',      (select max(last_seen) from public.devices d where d.user_id = a.user_id),
            'paid_count',     (select count(*) from public.payments p where p.user_id = a.user_id and p.status = 'paid'),
            'created_at',     a.created_at) as acc
          from public.accounts a
          where coalesce(p_search, '') = '' or a.email ilike '%' || p_search || '%'
          order by a.created_at desc
          limit greatest(1, least(coalesce(p_limit, 200), 1000))
        ) t), '[]'::jsonb)
  );
end
$$;

-- p_action: 'grant_days' (add p_days of Premium, 1-3650), 'unlimited_on', 'unlimited_off',
--           'stop' (pause Premium/Unlimited; remaining days are kept), 'resume' (continue it).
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
    when 'unlimited_on'  then update public.accounts set unlimited = true  where user_id = v_acc.user_id;
    when 'unlimited_off' then update public.accounts set unlimited = false where user_id = v_acc.user_id;
    when 'stop'          then update public.accounts set suspended = true  where user_id = v_acc.user_id;
    when 'resume'        then update public.accounts set suspended = false where user_id = v_acc.user_id;
    else
      return jsonb_build_object('ok', false, 'error', 'bad_action', 'message', 'Unknown action.');
  end case;

  insert into public.admin_actions (admin_email, target_email, action, days)
  values (v_admin, v_email, p_action, case when p_action = 'grant_days' then p_days end);

  return jsonb_build_object('ok', true) || public._status(v_acc.user_id);
end
$$;

-- ---------------------------------------------------------------- permissions

revoke all on function public._is_admin(uuid)                              from public, anon, authenticated;
revoke all on function public._premium(public.accounts)                    from public, anon, authenticated;
revoke all on function public._status(uuid)                                from public, anon, authenticated;
revoke all on function public.consume_use(text, text, text)                from public, anon;
revoke all on function public.admin_list_accounts(text, integer)           from public, anon;
revoke all on function public.admin_update_account(text, text, integer)    from public, anon;

grant execute on function public.consume_use(text, text, text)             to authenticated;
grant execute on function public.admin_list_accounts(text, integer)        to authenticated;
grant execute on function public.admin_update_account(text, text, integer) to authenticated;
grant execute on function public._is_admin(uuid)                           to service_role;
grant select on public.accounts to service_role;
