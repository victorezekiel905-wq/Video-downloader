// Shared Flutterwave + Supabase helpers for the payment Edge Functions.
import { createClient } from 'npm:@supabase/supabase-js@2';

export const FLW_API = 'https://api.flutterwave.com/v3';

/** Nigerians pay in naira; everyone else in US dollars. */
export const currencyFor = (country: unknown) =>
  String(country ?? '').trim().toUpperCase() === 'NG' ? 'NGN' : 'USD';

/** Current monthly price for a currency, from the public.prices table. */
export async function priceFor(currency: string): Promise<number> {
  const { data, error } = await adminClient().from('prices').select('amount').eq('currency', currency).single();
  if (error || !data) throw new Error(`No price set for ${currency}`);
  return Number(data.amount);
}

export const env = (name: string): string => {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing secret ${name}`);
  return v;
};

/**
 * A project API key. New projects provide keys as JSON lists (SUPABASE_SECRET_KEYS,
 * SUPABASE_PUBLISHABLE_KEYS: {"default": "sb_..."}); older projects provide one legacy key
 * (SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY). Both are supported, new keys first.
 */
function projectKey(listVar: string, legacyVar: string): string {
  const list = Deno.env.get(listVar);
  if (list) {
    try {
      const keys = JSON.parse(list) as Record<string, string>;
      const key = keys['default'] ?? Object.values(keys)[0];
      if (key) return key;
    } catch { /* fall back to the legacy key */ }
  }
  return env(legacyVar);
}
export const secretKey = () => projectKey('SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY');
export const publishableKey = () => projectKey('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY');

export const adminClient = () =>
  createClient(env('SUPABASE_URL'), secretKey(), { auth: { persistSession: false } });

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });

/** Test-mode keys (FLWSECK_TEST-...) take test cards only: no real money. */
export const testMode = () => /^FLWSECK_TEST/i.test(env('FLW_SECRET_KEY'));

/** Compares two secrets in constant time, so the webhook secret can't be guessed from response times. */
export function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(expected);
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Records a payment notice for the admin dashboard (never fails the payment itself). */
export async function logEvent(source: string, flwTxId: unknown, txRef: unknown, result: string) {
  try {
    await adminClient().from('payment_events').insert({
      source, result,
      flw_tx_id: flwTxId == null ? null : String(flwTxId).slice(0, 64),
      tx_ref: typeof txRef === 'string' ? txRef.slice(0, 80) : null,
    });
  } catch { /* logging only */ }
}

type Applied = { ok: boolean; reason: string; detail?: string; tx_ref?: string; flw_tx_id?: unknown };

async function flwGet(path: string) {
  const res = await fetch(`${FLW_API}${path}`, { headers: { Authorization: `Bearer ${env('FLW_SECRET_KEY')}` } });
  const body = await res.json().catch(() => null);
  return { res, body };
}

/**
 * Never trust a redirect or webhook body on its own: Flutterwave itself (with our secret key) must say
 * the transaction succeeded. The database then checks it is one of our checkouts, paid in full, in the
 * same currency the checkout was created in, before crediting 30 days.
 * Safe to call more than once for the same payment (apply_payment is idempotent).
 */
async function applyVerified(res: Response, body: any, expectedRef?: string): Promise<Applied> {
  const d = body?.data;
  if (!res.ok || body?.status !== 'success' || !d) return { ok: false, reason: 'verify_failed' };
  if (d.status !== 'successful') return { ok: false, reason: `payment_${d.status}`, tx_ref: d.tx_ref, flw_tx_id: d.id };
  if (typeof d.tx_ref !== 'string' || !d.tx_ref.startsWith('SC-')) return { ok: false, reason: 'not_swiftcipher', flw_tx_id: d.id };
  if (expectedRef && d.tx_ref !== expectedRef) return { ok: false, reason: 'wrong_reference', flw_tx_id: d.id };

  const args = {
    p_tx_ref: d.tx_ref,
    p_flw_tx_id: d.id,
    p_amount: Number(d.amount),
    p_currency: String(d.currency),
  };
  // A card payment comes with a card token (never the card number). The database keeps it only if the
  // customer chose "Renew automatically" for this checkout, so Premium can renew by itself.
  const c = d.card && typeof d.card.token === 'string' && d.card.token ? d.card : null;
  const card = c ? {
    token: c.token,
    email: typeof d.customer?.email === 'string' ? d.customer.email : null,
    brand: c.type ?? null,
    last4: c.last_4digits != null ? String(c.last_4digits) : null,
    expiry: c.expiry ?? null,
  } : null;
  const db = adminClient();
  let { data, error } = await db.rpc('apply_payment_card', { ...args, p_card: card });
  // Database not updated for auto-renew yet: credit the payment the old way.
  if (error && /apply_payment_card|PGRST202|Could not find the function/i.test(`${error.code} ${error.message}`)) {
    ({ data, error } = await db.rpc('apply_payment', args));
  }
  if (error) return { ok: false, reason: 'db_error', detail: error.message, tx_ref: d.tx_ref, flw_tx_id: d.id };
  return { ok: data === 'ok' || data === 'already_applied', reason: data as string, tx_ref: d.tx_ref, flw_tx_id: d.id };
}

/** For the webhook and the return page: they know Flutterwave's transaction id. */
export async function verifyAndApply(transactionId: string | number): Promise<Applied> {
  const { res, body } = await flwGet(`/transactions/${encodeURIComponent(String(transactionId))}/verify`);
  return applyVerified(res, body);
}

/** For "I have paid": we only know our own reference (tx_ref) for the checkout. */
export async function verifyReferenceAndApply(txRef: string): Promise<Applied> {
  const { res, body } = await flwGet(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
  return applyVerified(res, body, txRef);
}

/** Admin only: is payment set up right? (Test or Live keys, key accepted, webhook secret set.) */
export async function paymentHealth() {
  const h = { mode: 'unknown', key_ok: false, webhook_secret_set: !!Deno.env.get('FLW_SECRET_HASH') };
  try {
    h.mode = testMode() ? 'test' : 'live';
    const { res, body } = await flwGet('/balances');
    h.key_ok = res.ok && body?.status === 'success';
  } catch { /* key missing */ }
  return h;
}
