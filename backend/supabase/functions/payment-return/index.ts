// Where Flutterwave sends the user's browser after checkout.
// Verifies the payment too (in case the webhook is slow), then tells the user to go back to the app.
// Supabase serves Edge Function HTML as plain text, so this page is plain text on purpose.
import { logEvent, verifyAndApply } from '../_shared/flutterwave.ts';

const text = (msg: string) =>
  new Response(msg, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const status = url.searchParams.get('status');
  const transactionId = url.searchParams.get('transaction_id');

  if (status === 'cancelled') {
    return text('Payment cancelled. Nothing was charged.\n\nYou can close this tab and return to Swift Cipher.');
  }
  if (!transactionId) {
    return text('We could not find your payment details.\n\nIf you were charged, return to Swift Cipher and tap "I have paid". It updates within a few minutes.');
  }

  // Anyone can open this address, so it credits nothing by itself: Flutterwave must confirm the payment.
  const result = await verifyAndApply(transactionId);
  if (result.reason === 'ok') await logEvent('return', transactionId, result.tx_ref, result.reason);
  if (result.ok) {
    return text('Payment successful! Swift Cipher Premium is now active for 30 days.\n\nYou can close this tab and return to Swift Cipher.');
  }
  return text(
    `We could not confirm your payment yet (${result.reason}).\n\n` +
    'If you were charged, return to Swift Cipher and tap "I have paid". It updates within a few minutes.',
  );
});
