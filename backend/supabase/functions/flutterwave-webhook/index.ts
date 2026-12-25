// Flutterwave calls this URL after every payment (set it in Flutterwave → Settings → Webhooks).
// It checks the secret hash, re-verifies the transaction with Flutterwave, then credits 30 days.
import { env, json, verifyAndApply } from '../_shared/flutterwave.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  // Flutterwave sends the "Secret hash" you configured as the verif-hash header.
  const hash = req.headers.get('verif-hash');
  if (!hash || hash !== env('FLW_SECRET_HASH')) return json({ error: 'unauthorized' }, 401);

  const body = await req.json().catch(() => null);
  const transactionId = body?.data?.id;
  if (!transactionId) return json({ ignored: true });

  const result = await verifyAndApply(transactionId);
  console.log('webhook', transactionId, JSON.stringify(result));
  // Always 200 for a genuine Flutterwave call, so it doesn't keep retrying a failed payment.
  return json(result);
});
