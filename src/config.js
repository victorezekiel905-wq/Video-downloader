// Swift Cipher account server (Supabase). Fill these in from the Supabase dashboard:
//   SUPABASE_URL       Project Settings → Data API → Project URL
//   SUPABASE_ANON_KEY  Project Settings → API Keys → the Publishable key (sb_publishable_...),
//                      or on older projects the legacy "anon public" key.
// This key is meant to be public; the real protection is in the database functions.
// Never put the secret / service_role key here.
module.exports = {
  SUPABASE_URL: 'https://vlckvulhmkaxctjtjgbh.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_jmc1n2pUQ2ypJudZ2uB5wA_0ErG_n1F',
  // Shown until the server sends its current prices (the server's public.prices table wins).
  PRICES: { NGN: 1499, USD: 1.07 },
  FREE_DOWNLOADS: 7,
};
