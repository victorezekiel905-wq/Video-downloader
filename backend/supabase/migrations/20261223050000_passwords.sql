-- Swift Cipher: email + password accounts (no email code, no email setup needed).
-- These two functions handle forgotten passwords without sending any email.
-- Needs "Confirm email" turned OFF in Supabase (Authentication → Sign In / Providers → Email).

create extension if not exists pgcrypto with schema extensions;

-- "Forgot your password?" in the app: allowed only on a computer or phone that is already registered
-- to that email. "No such account" and "not this device" get the same answer, so it can't be used
-- to find out which emails have accounts.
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
   where a.email = lower(trim(coalesce(p_email, ''))) and d.device_id = p_device_id;
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'not_this_device',
      'message', 'For your safety, a forgotten password can only be changed on a computer or phone where you already use this account. Otherwise, please contact Swift Cipher support.');
  end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf', 10)), updated_at = now()
   where id = v_uid;
  return jsonb_build_object('ok', true);
end
$$;

-- Admin panel "Set password": gives a customer who forgot their password a new one.
create or replace function public.admin_set_password(p_email text, p_new_password text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_admin  text;
  v_email  text := lower(trim(coalesce(p_email, '')));
  v_target uuid;
begin
  if v_uid is null or not public._is_admin(v_uid) then raise exception 'admins only'; end if;
  select lower(email) into v_admin from auth.users where id = v_uid;
  if length(coalesce(p_new_password, '')) < 6 then
    return jsonb_build_object('ok', false, 'error', 'weak_password', 'message', 'The new password must have at least 6 characters.');
  end if;
  select user_id into v_target from public.accounts where email = v_email;
  if v_target is null then
    return jsonb_build_object('ok', false, 'error', 'no_account', 'message', v_email || ' has not signed in to Swift Cipher yet.');
  end if;
  if public._is_admin(v_target) and v_target <> v_uid then
    return jsonb_build_object('ok', false, 'error', 'is_admin', 'message', 'Each admin changes their own password.');
  end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf', 10)), updated_at = now()
   where id = v_target;
  insert into public.admin_actions (admin_email, target_email, action) values (v_admin, v_email, 'set_password');
  return jsonb_build_object('ok', true);
end
$$;

revoke all on function public.reset_password_on_device(text, text, text) from public;
revoke all on function public.admin_set_password(text, text)             from public, anon;
grant execute on function public.reset_password_on_device(text, text, text) to anon, authenticated;
grant execute on function public.admin_set_password(text, text)              to authenticated;
