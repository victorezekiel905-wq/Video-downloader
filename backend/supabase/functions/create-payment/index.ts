// Starts a Flutterwave checkout for one month of Swift Cipher Premium and returns the payment link.
// Price depends on the user's country: ₦1,499 in Nigeria, US$1.07 elsewhere (see public.prices).
// The app opens the link in the browser; Flutterwave then calls flutterwave-webhook.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { adminClient, currencyFor, env, FLW_API, json, priceFor, publishableKey, testMode } from '../_shared/flutterwave.ts';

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

  // Who is paying? Check the app's sign-in token with Supabase Auth (passed explicitly, as Supabase's
  // own Edge Function examples do, so it works with every supabase-js version).
  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'not_signed_in' }, 401);
  const userClient = createClient(env('SUPABASE_URL'), publishableKey(), {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: { user } } = await userClient.auth.getUser(token);
  if (!user?.email) return json({ error: 'not_signed_in' }, 401);

  const body = await req.json().catch(() => ({}));
  const currency = currencyFor(body?.country);
  let amount: number;
  try { amount = await priceFor(currency); } catch (e) { return json({ error: 'no_price', detail: String(e) }, 500); }

  const admin = adminClient();
  await admin.from('accounts').upsert(
    { user_id: user.id, email: user.email.toLowerCase() },
    { onConflict: 'user_id', ignoreDuplicates: true },
  );

  // Don't take money from accounts that couldn't use it: stopped by the admin, or already free.
  const { data: acc } = await admin.from('accounts').select('suspended, unlimited').eq('user_id', user.id).single();
  const { data: isAdmin } = await admin.rpc('_is_admin', { p_uid: user.id });
  if (acc?.suspended) {
    return json({ error: 'suspended', message: 'Premium on this account was stopped by Swift Cipher. Please contact support.' }, 403);
  }
  if (acc?.unlimited || isAdmin === true) {
    return json({ error: 'not_needed', message: 'This account already has unlimited downloads. No payment needed.' }, 409);
  }

  // At most 5 checkouts per 10 minutes per account (stops scripts flooding Flutterwave and the database).
  const { data: recent } = await admin.from('payments').select('tx_ref').eq('user_id', user.id)
    .gte('created_at', new Date(Date.now() - 10 * 60_000).toISOString()).limit(5);
  if ((recent?.length ?? 0) >= 5) {
    return json({ error: 'too_many', message: 'Too many payment attempts. Please wait 10 minutes and try again.' }, 429);
  }

  // The price and currency are decided here on the server; nothing the app sends can change them.
  const txRef = `SC-${crypto.randomUUID()}`;
  const live = !testMode();
  // Auto-renew only when the customer chose it in the app (older apps never ask, so never renew).
  const autoRenew = body?.auto_renew === true;
  const country = String(body?.country ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || null;
  const base = { tx_ref: txRef, user_id: user.id, amount, currency };
  let { error: insertError } = await admin.from('payments').insert({ ...base, live, kind: 'checkout', country, auto_renew: autoRenew });
  // Database not updated yet (missing columns): record the checkout with what it has rather than fail.
  if (insertError && /column|schema cache/i.test(insertError.message)) {
    ({ error: insertError } = await admin.from('payments').insert({ ...base, live }));
  }
  if (insertError && /live/.test(insertError.message)) {
    ({ error: insertError } = await admin.from('payments').insert(base));
  }
  if (insertError) return json({ error: 'db_error', detail: insertError.message }, 500);

  const res = await fetch(`${FLW_API}/payments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('FLW_SECRET_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tx_ref: txRef,
      amount,
      currency,
      redirect_url: `${env('SUPABASE_URL')}/functions/v1/payment-return`,
      // Bank transfer and USSD only exist for naira; international users pay by card.
      payment_options: currency === 'NGN' ? 'card,banktransfer,ussd' : 'card',
      customer: { email: user.email },
      customizations: {
        title: 'Swift Cipher Premium',
        description: autoRenew
          ? 'Unlimited downloads for 30 days. Paid by card, it renews every 30 days; turn it off anytime in the app.'
          : 'Unlimited downloads for 30 days',
      },
      meta: { user_id: user.id, country: String(body?.country ?? '') },
    }),
  });
  const flw = await res.json().catch(() => null);
  if (!res.ok || flw?.status !== 'success' || !flw?.data?.link) {
    return json({ error: 'payment_init_failed', detail: flw?.message ?? `HTTP ${res.status}` }, 502);
  }
  return json({ link: flw.data.link, tx_ref: txRef, currency, amount, mode: live ? 'live' : 'test', auto_renew: autoRenew });
});
