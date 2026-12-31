// "I have paid": asks Flutterwave directly about this user's recent unpaid checkouts, in case the webhook
// was slow or never arrived, and credits the ones that really succeeded (same checks as the webhook:
// Flutterwave must confirm it with our secret key, paid in full, in the right currency, credited once).
// It also renews Premium with the saved card when it is due (auto-renew), so a customer whose app is
// open never waits for the database timer. A user can only ever check their own checkouts. For admins it also reports whether payments are set
// up correctly (Test or Live mode, key accepted, webhook secret set).
import { createClient } from 'npm:@supabase/supabase-js@2';
import { adminClient, env, json, logEvent, paymentHealth, publishableKey, verifyReferenceAndApply } from '../_shared/flutterwave.ts';
import { runRenewals } from '../_shared/renew.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
      },
    });
  }
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'not_signed_in' }, 401);
  const userClient = createClient(env('SUPABASE_URL'), publishableKey(), {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: { user } } = await userClient.auth.getUser(token);
  if (!user) return json({ error: 'not_signed_in' }, 401);

  const body = await req.json().catch(() => ({}));
  const admin = adminClient();
  // This user's own unpaid checkouts from the last 2 days (at most 5).
  const { data: pending } = await admin.from('payments').select('tx_ref')
    .eq('user_id', user.id).eq('status', 'pending')
    .gte('created_at', new Date(Date.now() - 48 * 3600_000).toISOString())
    .order('created_at', { ascending: false }).limit(5);

  let applied = 0;
  for (const p of pending ?? []) {
    const r = await verifyReferenceAndApply(p.tx_ref);
    if (r.reason === 'ok') { applied++; await logEvent('check', r.flw_tx_id, p.tx_ref, r.reason); }
  }

  // Auto-renew: if this account's Premium is about to end (or has ended) and a card is saved, renew it
  // now (the database decides if it is due, so asking often charges nothing extra).
  let renewed = 0;
  if (body?.renew !== false) {
    try { renewed = (await runRenewals(user.id, 1)).renewed ?? 0; } catch { /* database not updated yet */ }
  }

  const out: Record<string, unknown> = { ok: true, checked: pending?.length ?? 0, applied, renewed };
  const { data: isAdmin } = await admin.rpc('_is_admin', { p_uid: user.id });
  if (isAdmin === true) out.health = await paymentHealth();
  return json(out);
});
