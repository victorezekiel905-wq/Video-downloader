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

/**
 * Never trust a redirect or webhook body on its own: ask Flutterwave directly whether the
 * transaction really succeeded. The database then checks it was paid in full, in the same
 * currency the checkout was created in, before crediting 30 days.
 * Safe to call more than once for the same payment (apply_payment is idempotent).
 */
export async function verifyAndApply(transactionId: string | number) {
  const res = await fetch(`${FLW_API}/transactions/${encodeURIComponent(String(transactionId))}/verify`, {
    headers: { Authorization: `Bearer ${env('FLW_SECRET_KEY')}` },
  });
  const body = await res.json().catch(() => null);
  const d = body?.data;
  if (!res.ok || body?.status !== 'success' || !d) return { ok: false, reason: 'verify_failed' };
  if (d.status !== 'successful') return { ok: false, reason: `payment_${d.status}` };
  if (typeof d.tx_ref !== 'string' || !d.tx_ref.startsWith('SC-')) return { ok: false, reason: 'not_swiftcipher' };

  const { data, error } = await adminClient().rpc('apply_payment', {
    p_tx_ref: d.tx_ref,
    p_flw_tx_id: d.id,
    p_amount: Number(d.amount),
    p_currency: String(d.currency),
  });
  if (error) return { ok: false, reason: 'db_error', detail: error.message };
  return { ok: data === 'ok' || data === 'already_applied', reason: data as string };
}
