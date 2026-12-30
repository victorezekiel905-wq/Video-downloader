// Flutterwave calls this URL after every payment (set it in Flutterwave → Settings → Webhooks).
// It checks the secret hash, re-verifies the transaction with Flutterwave, then credits 30 days.
import { env, json, logEvent, sameSecret, verifyAndApply } from '../_shared/flutterwave.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  // Flutterwave sends the "Secret hash" you configured as the verif-hash header.
  const hash = req.headers.get('verif-hash') ?? '';
  if (!sameSecret(hash, env('FLW_SECRET_HASH'))) return json({ error: 'unauthorized' }, 401);

  const body = await req.json().catch(() => null);
  const transactionId = body?.data?.id;
  if (!transactionId) {
    await logEvent('webhook', null, null, 'no_transaction_id');
    return json({ ignored: true });
  }

  // The body is only a hint: verifyAndApply asks Flutterwave itself before crediting anything.
  const result = await verifyAndApply(transactionId);
  await logEvent('webhook', transactionId, result.tx_ref ?? body?.data?.tx_ref, result.reason);
  console.log('webhook', transactionId, JSON.stringify(result));
  // Always 200 for a genuine Flutterwave call, so it doesn't keep retrying a failed payment.
  return json({ ok: result.ok, reason: result.reason });
});
