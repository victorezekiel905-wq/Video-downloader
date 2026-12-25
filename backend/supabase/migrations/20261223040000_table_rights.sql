-- Swift Cipher: table rights.
-- The apps never touch the tables directly, only through the database functions. Row Level Security
-- is on with no policies, and the apps' roles lose their table rights as well. Only the payment
-- functions (running with the secret / service_role key) read and write the tables they need.

revoke all on public.accounts, public.devices, public.usage_log, public.payments,
              public.prices, public.admins, public.admin_actions                from anon, authenticated;
grant usage on schema public                                                   to service_role;
grant select on public.prices                                                  to service_role;
grant select, insert, update on public.accounts, public.payments               to service_role;
