# Swift Cipher: accounts and payments setup

How the system works:

- A user creates an account with their **email and a password** and goes straight into the app. There's no email code and no email setup.
- **One free trial per device, for good.** The first account on a computer or phone gets that device's 7 free downloads. Another email can sign in on the same device, but gets **no free downloads there**: it goes straight to the payment window, and the admin dashboard flags it (**Flagged: shared device**). The app says which email used the device's free downloads, for example `v***@gmail.com`. Deleting accounts, freeing devices or reinstalling never gives a device a second free trial.
- **No free-trial farming.** New accounts get **no free downloads on virtual machines, emulators or rooted phones**, though they can still pay. A computer whose IDs were faked is still recognised by its disk, BIOS and motherboard serial numbers. **No internet-connection limit** (since 2027-01-02): every new person gets their 7 free downloads whatever network they use, because MTN, Airtel and Glo put many customers behind one shared address. A new account on an **old app version** (before 0.1.3) gets no free downloads until it updates. The dashboard flags these accounts (**Virtual machine**, **Connection limit**, **Old app**). The 7 free downloads themselves are 7 in total, never reset: the 8th always asks for payment, whether the 7 took five minutes or a year. See "Limits to know".
- Forgotten password: the user can set a new one on the computer or phone where the account was first used. Anywhere else, you set a new one for them in the admin panel (**Set password**).
- Each account gets **exactly 7 free downloads**. The 8th asks for payment. A failed or cancelled download is given back only if nothing finished downloading (at most 3 times per account).
- After that, the user pays through Flutterwave and **chooses a plan: 1 month, 3 months, 6 months or 1 year**. The price is the monthly price times the number of months (₦1,499 / ₦4,497 / ₦8,994 / ₦17,988; US$1.07 / 3.21 / 6.42 / 12.84). The plan adds 30, 90, 180 or 365 days. Change the monthly price and every plan follows. Apps older than 0.1.7 always buy 1 month.
- **Auto-renew.** Before paying, the customer sees **Renew automatically every 30 days with the card I pay with**, ticked by default. If they pay **by card** with it ticked, Premium renews by itself: about an hour before the plan ends, the server charges the same card for the same plan (a yearly plan renews yearly) and adds that time again. Nobody has to click anything. See "Auto-renew" below.
  - Not enough money on the card: it tries again every 24 hours, up to 15 times. Any payment the customer makes also resets this.
  - The customer can turn it off at any time (payment window → **Turn off auto-renew**). That deletes the saved card, and Premium stays on until its end date.
  - Bank transfer and USSD payments, and payments made with apps older than 0.1.7, don't renew by themselves. When Premium ends without a renewal, it closes at once and the payment window opens. Paying again opens it at once.
  - **Nigeria: ₦1,499 / month** (card, bank transfer or USSD).
  - **Everyone else: US$1.07 / month (the dollar equivalent of ₦1,499 at about ₦1,399 per dollar, December 2026)** (card).
  - The app chooses by the user's country: Windows region setting, or the phone's SIM/network. The server sets the actual charge, and you can change prices at any time without rebuilding the apps (see "Useful admin tasks" below).
- Everything is checked by the server, so reinstalling the app doesn't reset the free downloads.

How devices are identified:

| Platform | Identifier (any one matching is enough) |
|---|---|
| Windows | Windows machine ID, the network card's **MAC address**, and the motherboard's hardware ID |
| Android | Android device ID and the phone's Widevine hardware ID. Android 10+ blocks apps from reading the real MAC address, so it can't be used. Both survive uninstalling the app; the hardware ID also survives a factory reset. |

You need two free accounts: **Supabase** (the database and server) and **Flutterwave** (payments).

---

## Part 1: Supabase (about 15 minutes)

1. Go to <https://supabase.com>, sign in, and click **New project**.
   - Name: `swiftcipher`
   - Choose a strong database password and save it somewhere safe.
   - Region: the one closest to Nigeria (for example **West EU (London)**).
2. **Create the database (one file does everything).** Open **SQL Editor → New query**. Open the file
   **`Swift Cipher - Supabase database setup (all in one).sql`** (on your Desktop), copy all of it, paste it, and click **Run**.
   - At the end you should see one row: **Swift Cipher database is ready**, with the prices (NGN 1499, USD 1.07) and your admin email.
   - It creates the tables, the rules (7 free downloads, device lock, Premium, refunds), the payment check, your super-admin account and the keep-awake function.
   - It is safe to run again later. It never resets accounts, payments or prices you've changed.
   - If the SQL Editor warns that the query contains destructive operations, that's expected: the file removes old versions of its own functions before re-creating them. Confirm to run it.
   - Then run **`Swift Cipher - database update 2027-01-01.sql`** the same way. It adds the one-free-trial-per-device rule, the anti-farming rules (virtual machines, faked IDs, one connection) and auto-renew with its 15-minute timer. At the end it shows one row: **Swift Cipher update 2027-01-01 installed**. `timer_extension_on` and `web_calls_extension_on` should be **true**. If either is false, turn on **pg_cron** and **pg_net** under **Database → Extensions**, then run the file again.
   - (The same SQL is also in `backend/supabase/migrations/`, split into 10 files. You don't need to run those as well.)
   - **Already ran an older copy?** Run **`Swift Cipher - admin dashboard update.sql`** (if you haven't yet), then **`Swift Cipher - database update 2027-01-01.sql`**. Both keep every account, payment and price, and are safe to run twice. (The 2027-01-01 file includes everything from the 2026-12-30 and 2026-12-31 ones.)
3. **Let new accounts open straight away.** Go to **Authentication → Sign In / Providers**:
   - **Allow new users to sign up:** ON.
   - **Confirm email:** OFF. This is the important one. With it on, new accounts would wait for an email that never comes.
   - Under **Auth Providers**, **Email** must be enabled (it is by default).
   - Click **Save**.
4. **Create your own admin login, before the app is shared.** Go to **Authentication → Users → Add user → Create new user**:
   - Email: your admin email (the one in the `admins` table)
   - Password: one you choose and keep private.
   - Leave **Auto Confirm User** ticked, then click **Create user**.

   Use this email and password to sign in to the app as admin. Do it now: without email codes, whoever registers an email first owns it, and nobody else can take it once yours exists.
5. **Copy your keys into the apps.** Click **Connect** at the top of the dashboard, or go to **Project Settings → API Keys**, and copy:
   - **Project URL** (looks like `https://abcdxyz.supabase.co`)
   - **Publishable key** (starts with `sb_publishable_`). Older projects show an **anon public** key instead; that works too.

   Put both values in:
   - `src/config.js`: `SUPABASE_URL` and `SUPABASE_ANON_KEY` (Windows app)
   - `android/app/src/main/java/com/swiftcipher/app/Account.kt`: the same two names in the `Config` section at the top (Android app)

   > The publishable key is meant to be public and is safe inside the apps. **Never** put the **Secret key** (`sb_secret_…`) or the legacy `service_role` key in the apps.
6. **Keep the free project awake.** Supabase pauses free projects after about a week with no activity. Nothing is lost when that happens, but the apps can't sign in or check Premium until you press **Restore** in the dashboard. A free pinger prevents it:
   - Create a free account at **cron-job.org** and add a cron job:
     - URL: `https://vlckvulhmkaxctjtjgbh.supabase.co/rest/v1/rpc/keep_alive`
     - Schedule: every hour
     - Under **Advanced → Headers**, add the header `apikey` with your **Publishable key** as the value.
   - Test it once. The response should look like `{"ok": true, "db": true, ...}`. Turn on its failure emails so you hear about outages.
   - Premium end dates are stored as exact dates and times, so even after a pause everyone's Premium still ends at the right moment.

---

## Part 2: Flutterwave (about 20 minutes, plus verification time)

1. **Create an account** at <https://dashboard.flutterwave.com/signup>.
   - Choose **Nigeria** as your country.
   - Choose your account type. **Starter/Individual** works with your BVN and ID. **Business** needs your CAC registration documents.
2. **Complete verification (KYC)** under **Settings → Business preferences / Compliance**.
   - Add your bank account for payouts. Money from subscriptions is paid out here.
   - Flutterwave reviews this, usually within 1–3 working days. You can do all the testing below in **Test mode** while you wait.
3. **Get your secret key.**
   - Switch the dashboard to **Test mode** (toggle at the top).
   - Go to **Settings → API Keys** and copy the **Secret key** (it starts with `FLWSECK_TEST-`).
4. **Set up the webhook.** This is how Flutterwave tells Swift Cipher that someone paid.
   - Go to **Settings → Webhooks**.
   - URL: `https://vlckvulhmkaxctjtjgbh.supabase.co/functions/v1/flutterwave-webhook`
   - **Secret hash:** make up a long random password (for example 32 letters and numbers) and save it. You'll need it in Part 3.
   - Tick **Receive webhook response in JSON format**, and webhooks for successful charges if offered.
   - Click **Save**.
5. **International (US$) payments:** in the dashboard, check under **Settings → Business preferences / Payment methods** that card payments in **USD** are enabled for your account. Flutterwave may ask for extra KYC before it lets you accept international cards. Until USD is enabled, customers outside Nigeria will see an error on the payment page. USD payments are paid into your Flutterwave USD balance, and you can withdraw or convert them from there.
6. **Fees:** Flutterwave charges a percentage of each payment, roughly 1.4% for local Nigerian payments (about ₦21 on ₦1,499) and more for international cards (often around 4–5%). Check their current pricing page.

---

## Part 3: Deploy the payment functions (about 10 minutes)

Run these from the `backend` folder of the project. They need Node.js. The `npx` commands download the Supabase tool automatically.

```powershell
cd Desktop\ClipFetch\backend
npx supabase login                              # opens the browser to sign in
npx supabase link --project-ref vlckvulhmkaxctjtjgbh

# Secrets (kept on the server, never in the apps)
npx supabase secrets set FLW_SECRET_KEY=FLWSECK_TEST-xxxxxxxx FLW_SECRET_HASH=your-secret-hash

npx supabase functions deploy create-payment --no-verify-jwt
npx supabase functions deploy check-payment --no-verify-jwt
npx supabase functions deploy flutterwave-webhook --no-verify-jwt
npx supabase functions deploy payment-return --no-verify-jwt
npx supabase functions deploy auto-renew --no-verify-jwt
```

Notes:
- Supabase provides the project URL and keys to the functions automatically. The functions work with both the new keys (publishable/secret) and the legacy ones (anon/service_role).
- `--no-verify-jwt` is correct for all five. `create-payment` and `check-payment` check the user's sign-in themselves and refuse anyone not signed in, so Supabase's gateway check isn't needed. `auto-renew` only answers the database's own timer, which sends a private key stored in the database (`renew_config.run_key`). Leaving it off means the functions work the same with the new and the old key types.
- `check-payment` is the app's **I have paid** button: it asks Flutterwave directly about the user's own recent checkouts, in case Flutterwave's webhook notice is slow or lost, and applies the same checks as the webhook.

**How a payment is protected:**
- The price and currency are set on the server (`prices` table); nothing the app sends can change them.
- Premium is only turned on after Flutterwave itself, asked with the secret key, says the transaction succeeded, and only if it is one of our checkouts (`SC-…`), paid in full, in the currency the checkout was created in. Each payment counts once.
- Webhook notices must carry the exact secret hash (compared in constant time), and even then are only a hint: the transaction is always re-checked with Flutterwave.
- Test-mode and Live-mode payments are kept apart by Flutterwave. A test-card payment can't open Premium once you use Live keys. Payments record which mode they were made in, and "money received" counts Live payments only.
- At most 5 checkouts per account per 10 minutes. Stopped and unlimited accounts can't pay.
- The apps can't read or write any table. Crediting a payment (`apply_payment`) can only be done by the payment functions.

### Auto-renew

How it works:
- A card payment gives Swift Cipher a **card token** from Flutterwave, never the card number. It is kept in `saved_cards`, which no app can read, and only if the customer ticked **Renew automatically**. The token can only be charged together with your Flutterwave secret key.
- A database timer (`pg_cron`, every 15 minutes) wakes the `auto-renew` function whenever an account is within 60 minutes of its end. The function charges the token through Flutterwave's tokenized charge (`/v3/tokenized-charges`) for the current price in the `prices` table. It asks Flutterwave again to confirm the charge (the same checks as any payment), then adds 30 days.
- The app also asks for the renewal itself when Premium is about to end, so it renews on time even if the timer is late.
- **One charge at a time per account.** A renewal whose answer hasn't come back blocks the next one until Flutterwave confirms it either way, so a slow answer can never cause a double charge.
- Paused (shown to the customer, with **Try my card again**): the bank asked for a confirmation code, the card expired or is invalid, 15 declines in a row, or Premium ended over 45 days ago.

**Ask Flutterwave to allow charging saved cards (do this once).** Charging a saved card without the customer present is called **tokenized charges** or **card on file**. Flutterwave may need to switch this on for your account: email **hi@flutterwavego.com** (or your account manager) from your Flutterwave login email. Ask them to enable *tokenized card charges (card on file / recurring, no OTP)* for your Live account. Until they do, the bank may ask for a confirmation on renewals. When that happens, the renewal is paused for that customer and the app asks them to pay as usual. Nobody is charged without it going through.

Check it is working: **Admin → Payments** shows **Auto-renew timer is running**, the number of cards on auto-renew, and renewals (tagged **Auto-renew**) in the payment list.

Settings (SQL Editor, optional):

```sql
-- Renew 2 hours before the end instead of 1; retry every 12 hours; pause after 10 declines.
update public.renew_config set lead_minutes = 120, retry_hours = 12, max_failures = 10;
-- Switch auto-renew off for everyone (cards stay saved).
update public.renew_config set enabled = false;
-- See who is on auto-renew.
select a.email, c.brand, c.last4, c.failures, c.last_result, c.stopped_reason
  from public.saved_cards c join public.accounts a using (user_id);
```

---

## Part 4: Test a payment (Test mode, no real money)

1. Rebuild and open the app. Create a test account (any email you own, not your admin email) and use up the 7 free downloads.
2. On the 8th download the subscribe window opens. Click **Subscribe for ₦1,499**. If your Windows region isn't Nigeria, it shows **$1.07** instead.
3. Pay on the Flutterwave page with one of the **test cards** from Flutterwave's docs
   (<https://developer.flutterwave.com/docs/test-cards>).
4. Return to Swift Cipher. Within a few seconds it should show **Premium · until …** (30 days from today). If it doesn't, click **I have paid**: the app then asks Flutterwave directly.
5. To check from the server side, sign in as admin and open **Admin → Payments**. The payment should show **Paid** and **Test**. (Or open Supabase **Table Editor → payments**: `status = paid`, `live = false`.)
6. Test payments never count in **Money received**, and once you switch to Live keys they can no longer open Premium.

---

## Part 5: Go live

1. When Flutterwave approves your account, switch the dashboard to **Live mode**.
2. Copy the **live** secret key (`FLWSECK-…`) and set the webhook again in Live mode, with the same URL and secret hash.
3. Update the server secret:
   `npx supabase secrets set FLW_SECRET_KEY=FLWSECK-xxxxxxxx`
4. Rebuild both apps and upload the new installer and APKs.

## Admin (you)

- **Who is admin:** the emails in the `admins` table. Your admin email is added by your private all-in-one setup SQL (it is deliberately not stored in this repository). The admin is also tied to that email's own login (`admins.user_id`): if that login were ever deleted, a new sign-up with the same email would **not** be admin until you tie it again in the SQL Editor.
- **What admins get:** sign in with that email in the Windows app and you get unlimited downloads without paying, and an **Admin** button at the top.
- **Admin dashboard** (the **Admin** button):
  - Counts you can click to list those accounts: **All accounts, Active Premium, Expired, Paying customers, Free trial, Trial used up** (must pay now), **Unlimited, Stopped, Flagged**. Flagged accounts carry a tag:
    - **Shared device:** a second email on a computer or phone whose free trial another account used. Hover the tag to see which account.
    - **Virtual machine:** signed up on a virtual machine, emulator or rooted phone.
    - **Connection limit:** only if the connection check is switched back on (it is off since 2027-01-02).
    - **Old app:** signed up on an app older than 0.1.3.
    - These three tags disappear once the account pays.
  - **Money received** (Live payments only): last 30 days and in total.
  - Each account shows its status, Premium end date, free downloads used, devices (Windows/Android), payments and when it was last used.
  - **Payments** tab: every checkout (Waiting/Paid, Test/Live), and whether payments are set up right: Live or Test mode, secret key accepted, webhook secret set, and the last notice received from Flutterwave.
- **Buttons on each account:**
  - **Give time:** approves the account with Premium for the time chosen in **Time to give** (days, weeks, months or years, e.g. a promo of 2 weeks or 1 year). It is added on top of any time left, and lifts a Stop.
  - **End Premium:** ends their Premium time now.
  - **Unlimited on / off:** free downloads with no end date (lets someone run by default).
  - **Stop:** turns their Premium off at once. Remaining days are kept, and they can't pay while stopped.
  - **Continue:** turns it back on.
  - **Free devices:** releases their devices, for a customer who changed computers or phones (more than 3). The devices' free downloads are not given again to anyone.
  - **Set password:** for a customer who forgot their password and isn't on their own device. Type the new password in **New password**, click **Set password** on their row, then tell them the new password.
- **Who you can manage:** only people who have signed in at least once. The panel says so if you try someone else.
- **Audit log:** every admin action is recorded in the `admin_actions` table.
- **Your own device:** your computer (or phone) is tied to your admin email like any other device, so sign in on your own machine.
- **Adding another admin:** first create their login in **Authentication → Users → Add user** (so nobody else can register that email), then run `insert into admins (email) values ('someone@example.com');` in the SQL Editor.

**Automatic rules (no one has to do anything):**
- **On every download:** the server checks the subscription, to the second.
- **When Premium runs out:** the next download is blocked, and the app's label switches to "Premium ended" by itself.
- **When the person pays:** Flutterwave notifies the server, 30 days are added, and it works immediately. The app picks it up within seconds while the payment window is open, otherwise within 5 minutes or when the window is reopened.
- **If Flutterwave's notice is slow or lost:** while the payment window is open, the app asks Flutterwave about the user's own checkout every 30 seconds (and at once on **I have paid**, and when the app starts with Premium ended), so a paid customer is never left locked out.

## Useful admin tasks (Supabase SQL Editor)

```sql
-- Change a price (takes effect immediately, no app update needed):
update prices set amount = 1999 where currency = 'NGN';
update prices set amount = 1.49 where currency = 'USD';

-- Give someone Premium manually (for example a refund or a gift), 30 days:
update accounts set sub_expires_at = greatest(coalesce(sub_expires_at, now()), now()) + interval '30 days'
where email = 'customer@example.com';

-- Accounts flagged for using a device whose free trial another account used:
select email, device_owner, state from _admin_rows() where shared_device order by created_at desc;

-- Accounts whose free trial is held back (virtual machine / emulator / rooted, or busy connection):
select email, trial_hold, state from _admin_rows() where trial_hold is not null order by created_at desc;

-- Change the anti-farming limits (new free trials per internet connection; virtual machines on/off):
-- (per_network_total = new free trials per internet connection, for good. 2147483647 = off, the
--  setting since 2027-01-02: shared mobile-network addresses turned real first-time users away.)
update trial_rules set per_network_total = 2147483647, block_virtual = true, require_app_check = true;

-- Recent payments:
select * from payments order by created_at desc limit 50;
```

## Limits to know

**What is enforced by the server** (the app can't change it):
- **Sign-in required:** no downloads, and not even video previews, without a signed-in account (email + password).
- **Forgotten passwords** can be reset only on the device where that account was first used, or by an admin. Nobody can take over someone else's account by typing their email, even on a shared computer.
- **Exactly 7 free videos per account.** A playlist counts one per video, and it is refused if there aren't enough free downloads left.
- **One free trial per device.** A device is recognised by its machine ID, MAC address **and** hardware ID: the motherboard UUID on Windows, the Widevine ID on Android. Matching any one of them is enough, so reinstalling Windows, a factory reset or changing the MAC doesn't give new free downloads. Another email on the same device can sign in and pay, but never gets that device's free downloads, and is flagged in the dashboard.
- **Faked device IDs:** a "new" Windows computer is also matched by its system disk, BIOS and motherboard serial numbers (placeholders such as "To be filled by O.E.M." are ignored). Tools that fake the machine ID, MAC and motherboard UUID rarely change all of these. A computer that already had its free trial is never re-judged by these extra serials, so a serial two computers happen to share can't take an existing customer's free downloads away.
- **Virtual machines and emulators:** a new account on VMware, VirtualBox, Hyper-V / Windows Sandbox, QEMU/KVM, Parallels or a cloud PC, or on an Android emulator (Android Studio, BlueStacks, Nox, MEmu, LDPlayer, MuMu, Genymotion) or a rooted phone (Magisk, SuperSU, KernelSU, Xposed/LSPosed), gets no free downloads. Paying works there as usual. Chromebooks are not counted as emulators. Turn this off with `update trial_rules set block_virtual = false;`.
- **One internet connection (SWITCHED OFF since 2027-01-02** by `20270102000000_no_connection_limit.sql`, because shared MTN/Airtel/Glo addresses turned real first-time users away; what follows describes it if switched back on)**:** at most 3 new free trials on the same connection, **for good** (an IPv6 home network counts as one). There is no daily, monthly or yearly reset, and waiting never unlocks anything. **This is the check a modified app can't skip,** because the server sees the connection itself: the address comes from Cloudflare's header and the address Supabase's proxy adds, never from what the caller writes. Only a hash of the address is stored. Set it to 1 for the strictest rule (`update trial_rules set per_network_total = 1;`). Be aware: mobile networks put many people behind one address, so a strict limit can also deny the free trial to genuine new customers who share it. They see the payment window instead.
- **Old app versions:** a new account on an app older than 0.1.3 (which has no virtual-machine check) gets no free downloads until it updates. Accounts that already had their free trial are not affected.
- The four rules above (faked IDs, virtual machines, one connection, old apps) apply only to an account's **first** free trial. An account that already has it can add its 2nd and 3rd device anywhere (its 7 free downloads are shared across them).
- **At most 3 devices per account,** so one paid account can't be shared around. The admin **Free devices** button handles customers who change computers.
- **Refunds for failed or cancelled downloads:** at most 3 in an account's lifetime. Nothing is refunded if any file was saved, and unfinished pieces are deleted.
- **Premium:**
  - It works only while paid. It ends to the second (server clock, so changing the PC clock does nothing).
  - Downloads already running are stopped at that moment, and the payment window opens.
  - A payment turns it back on immediately.
  - Payments are checked with Flutterwave: amount, currency, never counted twice, and only the server can credit them.
- **Installed Windows app:** it refuses debugging switches, and won't start if its files are modified.

**What no app can prevent (be aware):**
- **The download engine is free software.** Swift Cipher uses yt-dlp, which is free and public. A technical person can download yt-dlp from GitHub and use it directly without Swift Cipher. The paywall is for Swift Cipher's convenience, not for yt-dlp itself.
- **Modified apps:** someone with programming skills could build a modified copy of the app. The server still won't give them free downloads beyond the rules above, but a fully rewritten client can skip asking. On Android, Google's Play Integrity check can block modified apps only if the app is distributed through the Play Store.
- **Several devices:** a person with several computers or phones can create one account per device, each with 7 free downloads.
- **Device IDs come from the device.** Someone technical who changes **every** hardware serial, hides a virtual machine well, **and** uses a new internet connection each time (for example a VPN, or switching mobile data off and on) can still get a few extra free trials. Each costs them real effort for 7 downloads. (With the connection limit off, a script that fakes many devices is the remaining gap; watch the dashboard and switch the limit back on if it is ever abused.) Rarely, a low-cost phone reports the same hardware ID as another phone, or a PC is wrongly taken for a virtual machine: its owner would be flagged by mistake. If a flagged customer insists the device is theirs alone, use **Give time** as goodwill.
