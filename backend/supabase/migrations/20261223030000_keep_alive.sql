-- Swift Cipher: keep the free Supabase project awake.
-- Free projects pause after about a week without activity. A free pinger (cron-job.org) calls
-- this regularly (for example every hour); it runs a real database query, so the project
-- always counts as active. It reveals nothing about users.
--   URL: https://<project-ref>.supabase.co/rest/v1/rpc/keep_alive   (header  apikey: <publishable/anon key>)

create or replace function public.keep_alive()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('ok', true, 'time', now(), 'db', (select count(*) > 0 from public.prices))
$$;

revoke all on function public.keep_alive() from public;
grant execute on function public.keep_alive() to anon, authenticated;
