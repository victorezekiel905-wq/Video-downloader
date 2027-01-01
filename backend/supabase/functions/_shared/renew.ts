// Auto-renew: charges the saved card token of accounts whose Premium is about to end (or has ended).
// The database decides who is due (renew_claim) and records every attempt; this only talks to Flutterwave.
// Every success is verified with Flutterwave again before any days are added (verifyAndApply).
import { adminClient, env, FLW_API, logEvent, testMode, verifyAndApply, verifyReferenceAndApply } from './flutterwave.ts';

type Job = { tx_ref: string; token: string; email: string; currency: string; country: string; amount: number; months?: number };
type Outcome = 'renewed' | 'failed' | 'unknown';

/** Turns Flutterwave's answer into words for the customer, and decides if trying again can help. */
export function explainDecline(message: string): { text: string; hard: boolean } {
  const m = message.toLowerCase();
  if (/insufficient|not enough|low balance|exceed|limit/.test(m)) {
    return { text: 'There was not enough money on your card. We will try again tomorrow.', hard: false };
  }
  if (/authori[sz]|otp|\bpin\b|3ds|3d secure|redirect|authenticat|verification/.test(m)) {
    return { text: 'Your bank asked for a confirmation, so your card could not be charged automatically. Please pay in the app.', hard: true };
  }
  if (/expired card|card (has )?expired|invalid card|invalid token|token .*(invalid|not found|expired)|lost|stolen|closed/.test(m)) {
    return { text: 'Your saved card can no longer be charged. Please pay in the app with a new card.', hard: true };
  }
  return { text: `Your card was declined (${message.slice(0, 120)}). We will try again tomorrow.`, hard: false };
}

async function recordFailure(txRef: string, text: string, hard: boolean) {
  await adminClient().rpc('renew_result', { p_tx_ref: txRef, p_result: text, p_hard: hard });
}

async function chargeOne(j: Job): Promise<Outcome> {
  let res: Response, body: any;
  try {
    res = await fetch(`${FLW_API}/tokenized-charges`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('FLW_SECRET_KEY')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: j.token, email: j.email, currency: j.currency, country: j.country,
        amount: Number(j.amount), tx_ref: j.tx_ref,
        narration: `Swift Cipher Premium, ${({ 3: '3 months', 6: '6 months', 12: '1 year' } as Record<number, string>)[Number(j.months)] ?? '30 days'} (auto-renew)`,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    body = await res.json().catch(() => null);
  } catch {
    return 'unknown';                      // no answer: settled later by its reference (never charged twice)
  }
  const d = body?.data;
  if (d?.status === 'successful' && d?.id != null) {
    const v = await verifyAndApply(d.id);  // Flutterwave must confirm it before any days are added
    await logEvent('renew', d.id, j.tx_ref, v.reason);
    return v.ok ? 'renewed' : 'unknown';
  }
  if (!body || res.status >= 500) return 'unknown';
  const auth = d?.meta?.authorization ?? body?.meta?.authorization ?? d?.auth_url ?? null;
  if (d?.status === 'pending' && !auth) return 'unknown';
  const message = String(auth ? 'authorization required' : (d?.processor_response || body?.message || d?.status || `HTTP ${res.status}`));
  const why = explainDecline(message);
  await recordFailure(j.tx_ref, why.text, why.hard);
  await logEvent('renew', d?.id ?? null, j.tx_ref, `declined: ${message}`.slice(0, 200));
  return 'failed';
}

/**
 * Settles unanswered renewals, then charges the accounts that are due.
 * userId: only this account (when the app asks); otherwise everyone due (the database timer).
 */
export async function runRenewals(userId: string | null = null, limit = 10) {
  const db = adminClient();
  const out = { settled: 0, tried: 0, renewed: 0, failed: 0, waiting: 0 };

  const { data: open, error: openError } = await db.rpc('renew_open', { p_user: userId });
  if (openError) return { ...out, error: openError.message };
  for (const p of (open as { tx_ref: string; age_s: number }[]) ?? []) {
    const r = await verifyReferenceAndApply(p.tx_ref);
    if (r.ok) { out.settled++; await logEvent('renew', r.flw_tx_id, p.tx_ref, r.reason); continue; }
    if (/^payment_(failed|cancelled|error)/.test(r.reason)) {
      await recordFailure(p.tx_ref, 'Your card was declined. We will try again tomorrow.', false); out.failed++;
    } else if (p.age_s > 3600 && r.reason === 'verify_failed') {
      // Flutterwave has no such charge an hour later: it never went through.
      await recordFailure(p.tx_ref, 'The bank did not answer. We will try again tomorrow.', false); out.failed++;
    } else out.waiting++;
  }

  const { data: jobs, error } = await db.rpc('renew_claim', { p_live: !testMode(), p_user: userId, p_limit: limit });
  if (error) return { ...out, error: error.message };
  for (const j of (jobs as Job[]) ?? []) {
    out.tried++;
    const r = await chargeOne(j);
    if (r === 'renewed') out.renewed++; else if (r === 'failed') out.failed++; else out.waiting++;
  }
  return out;
}
