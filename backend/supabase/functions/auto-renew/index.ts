// Auto-renew: the database timer (pg_cron, every 15 minutes) calls this with its own key
// (renew_config.run_key) when an account's Premium is about to end. It charges the saved card and adds
// 30 days. Deploy with --no-verify-jwt; the key check below is what keeps others out.
import { adminClient, json } from '../_shared/flutterwave.ts';
import { runRenewals } from '../_shared/renew.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const key = req.headers.get('x-renew-key') ?? '';
  const { data: ok } = await adminClient().rpc('renew_key_ok', { p_key: key });
  if (ok !== true) return json({ error: 'unauthorized' }, 401);
  const result = await runRenewals(null, 10);
  console.log('auto-renew', JSON.stringify(result));
  return json({ ok: true, ...result });
});
