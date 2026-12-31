package com.swiftcipher.app

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** Account server settings. Same values as the Windows app's src/config.js. */
object Config {
    const val SUPABASE_URL = "https://vlckvulhmkaxctjtjgbh.supabase.co"
    // Supabase → Project Settings → API Keys: the Publishable key (sb_publishable_...),
    // or on older projects the legacy "anon public" key. Never the secret / service_role key.
    const val SUPABASE_ANON_KEY = "sb_publishable_jmc1n2pUQ2ypJudZ2uB5wA_0ErG_n1F"
    // Shown until the server sends its current prices (the server's public.prices table wins).
    const val PRICE_NGN = 1499.0
    const val PRICE_USD = 1.07
    const val FREE_DOWNLOADS = 7
    val configured get() = !(SUPABASE_URL + SUPABASE_ANON_KEY).contains("YOUR-")
}

data class AccountStatus(
    val email: String,
    val freeLimit: Int,
    val freeUsed: Int,
    val freeLeft: Int,
    val subscribed: Boolean,
    val subExpiresAt: String?,
    val prices: Map<String, Double> = emptyMap(),
    val isAdmin: Boolean = false,
    val unlimited: Boolean = false,
    val suspended: Boolean = false,
    val serverTime: String? = null,
    /** Another account already used this phone's free downloads: this account must subscribe to download here. */
    val deviceTrialUsed: Boolean = false,
    /** That other account's email, masked (e.g. "j***@gmail.com"). */
    val deviceOwner: String? = null,
    /** No free trial: "virtual" (emulator / rooted phone), "network" (this connection's new-account trials are used up). */
    val trialHold: String? = null,
    /** The server's explanation of [trialHold], shown in the payment window. */
    val trialMessage: String? = null,
) {
    /** No Premium and no free downloads left: nothing can be downloaded until a payment is made. */
    val mustPay get() = !subscribed && !suspended && !isAdmin && !unlimited && freeLeft <= 0

    companion object {
        fun from(o: JSONObject) = AccountStatus(
            email = o.optString("email"),
            freeLimit = o.optInt("free_limit", Config.FREE_DOWNLOADS),
            freeUsed = o.optInt("free_used"),
            freeLeft = o.optInt("free_left"),
            subscribed = o.optBoolean("subscribed"),
            subExpiresAt = o.optString("sub_expires_at").takeIf { it.isNotEmpty() && it != "null" },
            prices = o.optJSONObject("prices")?.let { p -> p.keys().asSequence().associateWith { p.optDouble(it) } }.orEmpty(),
            isAdmin = o.optBoolean("is_admin"),
            unlimited = o.optBoolean("unlimited"),
            suspended = o.optBoolean("suspended"),
            serverTime = o.optString("server_time").takeIf { it.isNotEmpty() && it != "null" },
            deviceTrialUsed = o.optBoolean("device_trial_used"),
            deviceOwner = o.optString("device_owner").takeIf { it.isNotEmpty() && it != "null" },
            trialHold = o.optString("trial_hold").takeIf { it.isNotEmpty() && it != "null" },
            trialMessage = o.optString("trial_message").takeIf { it.isNotEmpty() && it != "null" },
        )
    }
}

class AccountException(
    message: String,
    val code: String,
    val registeredEmail: String? = null,
    val status: Int = 0,          // HTTP status from the server, when there was one
    val reason: String? = null,   // Supabase's machine-readable reason, e.g. "invalid_credentials"
) : Exception(message)

/**
 * Email + password sign-in, the 7-free-downloads counter and the subscription, all decided by
 * the server so reinstalling the app can't reset anything.
 *
 * Android does not let apps read the real MAC address (it returns 02:00:00:00:00:00 since
 * Android 10), so the phone is identified by its Android device ID instead, which survives
 * uninstalling and reinstalling the app, plus its Widevine hardware ID, which also survives a
 * factory reset. A phone's 7 free downloads are given once: another email signed in on the same
 * phone can use the app only with Premium (the server decides; see 20261230000000_device_trial.sql).
 */
object Account {
    private const val PREFS = "account"
    private lateinit var ctx: Context
    lateinit var deviceId: String
        private set
    /** Widevine DRM hardware ID (hashed): survives factory resets and app reinstalls. */
    var hwHash: String? = null
        private set
    @Volatile var status: AccountStatus? = null
        private set

    @SuppressLint("HardwareIds")
    fun init(context: Context) {
        ctx = context.applicationContext
        val androidId = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID)
            ?.takeIf { it.length >= 8 && it != "9774d56d682e549c" && it.any { c -> c != '0' } }
        // A few phones report no Android ID, or one known to be shared by many phones. Those get an ID
        // made for this install instead, so different phones are never taken for the same one.
        deviceId = sha(if (androidId != null) "android:$androidId" else "install:${installId()}")
        hwHash = widevineId()?.let { sha("hw:$it") }
        check = deviceCheck()
    }

    /** What the free-trial check saw: {"virtual": emulator?, "rooted": rooted/hooked?, "signs": [...]}. */
    private var check: JSONObject = JSONObject()

    /**
     * Emulators (Android Studio, BlueStacks, Nox, MEmu, LDPlayer, MuMu, Genymotion) and rooted phones get no
     * free downloads: they are how free trials are farmed (a new "phone" in seconds, or a faked device ID).
     * They can still subscribe. Chromebooks run Android apps for real and are not counted as emulators.
     */
    private fun deviceCheck(): JSONObject {
        val emu = mutableListOf<String>()
        val root = mutableListOf<String>()
        val pm = ctx.packageManager
        val chromebook = pm.hasSystemFeature("org.chromium.arc") || pm.hasSystemFeature("org.chromium.arc.device_management")
        fun has(pkg: String) = runCatching { pm.getPackageInfo(pkg, 0); true }.getOrDefault(false)
        fun exists(path: String) = runCatching { java.io.File(path).exists() }.getOrDefault(false)
        val fp = android.os.Build.FINGERPRINT.orEmpty().lowercase()
        val hw = android.os.Build.HARDWARE.orEmpty().lowercase()
        val product = android.os.Build.PRODUCT.orEmpty().lowercase()
        val model = android.os.Build.MODEL.orEmpty().lowercase()
        val maker = android.os.Build.MANUFACTURER.orEmpty().lowercase()
        if (!chromebook) {
            if (fp.startsWith("generic") || fp.contains("emulator") || fp.contains("sdk_gphone") || fp.contains("vbox")) emu += "fingerprint"
            if (hw in setOf("goldfish", "ranchu", "vbox86", "nox", "ttvm_x86") || hw.contains("vbox")) emu += "hardware:$hw"
            if (Regex("(^|_)sdk(_|$)|sdk_gphone|emulator|simulator|vbox86p|^nox").containsMatchIn(product)) emu += "product:$product"
            if (model.contains("emulator") || model.contains("android sdk built for") || model.contains("sdk_gphone")) emu += "model"
            if (maker.contains("genymotion")) emu += "maker"
            android.os.Build.SUPPORTED_ABIS.firstOrNull()?.takeIf { it.startsWith("x86") }?.let { emu += "cpu:$it" }
            listOf("/dev/socket/qemud", "/dev/qemu_pipe", "/system/lib/libc_malloc_debug_qemu.so", "/sys/qemu_trace",
                "/system/bin/qemu-props", "/dev/vboxguest", "/dev/vboxuser", "/system/bin/nox-prop", "/system/bin/ldinit",
                "/system/bin/microvirt-prop", "/system/bin/androVM-prop", "/data/.bluestacks.prop")
                .filter(::exists).forEach { emu += "file:${it.substringAfterLast('/')}" }
            listOf("com.bluestacks.settings", "com.bluestacks.home", "com.bluestacks.appmart", "com.bignox.app", "com.vphone.launcher",
                "com.microvirt.tools", "com.microvirt.launcher", "com.ldmnq.launcher3", "com.android.ld.appstore", "com.mumu.launcher",
                "com.netease.nemu_vapi_android", "com.genymotion.superuser")
                .filter(::has).forEach { emu += "app:$it" }
        }
        listOf("/system/bin/su", "/system/xbin/su", "/sbin/su", "/su/bin/su", "/system/su", "/vendor/bin/su",
            "/data/local/xbin/su", "/data/local/bin/su", "/system/sd/xbin/su", "/data/adb/magisk", "/data/adb/ksu")
            .filter(::exists).forEach { root += "file:$it" }
        listOf("com.topjohnwu.magisk", "eu.chainfire.supersu", "com.noshufou.android.su", "com.koushikdutta.superuser",
            "me.weishu.kernelsu", "de.robv.android.xposed.installer", "org.lsposed.manager")
            .filter(::has).forEach { root += "app:$it" }
        return JSONObject()
            .put("virtual", emu.isNotEmpty())
            .put("rooted", root.isNotEmpty())
            .put("signs", org.json.JSONArray((emu + root).take(8)))
            .put("v", 1)
    }

    /** Random ID kept for as long as the app is installed (its own file: signing out doesn't clear it). */
    private fun installId(): String {
        val p = ctx.getSharedPreferences("install", Context.MODE_PRIVATE)
        return p.getString("id", null) ?: java.util.UUID.randomUUID().toString().also { p.edit().putString("id", it).apply() }
    }

    private fun widevineId(): String? = runCatching {
        val drm = android.media.MediaDrm(java.util.UUID(-0x121074568629b532L, -0x5c37d8232ae2de13L))
        try {
            drm.getPropertyByteArray(android.media.MediaDrm.PROPERTY_DEVICE_UNIQUE_ID).joinToString("") { "%02x".format(it) }
        } finally {
            if (android.os.Build.VERSION.SDK_INT >= 28) drm.close() else @Suppress("DEPRECATION") drm.release()
        }
    }.getOrNull()?.takeIf { it.length >= 16 }

    // Only servers older than the 2026-12-30 database update refuse a second email outright.
    private fun takenMessage(owner: String) =
        "This phone is already registered to $owner, and its free downloads have been used by that account. " +
        "Please sign in with that email. Using another email on this phone is not allowed."

    private fun prefs() = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val signedIn get() = prefs().getString("refresh_token", null) != null
    val email: String get() = status?.email ?: prefs().getString("email", "").orEmpty()

    private fun sha(s: String): String =
        MessageDigest.getInstance("SHA-256").digest("swiftcipher:$s".toByteArray())
            .joinToString("") { "%02x".format(it) }

    // ---------- HTTP ----------

    private fun call(path: String, body: JSONObject?, auth: Boolean, retried: Boolean = false): JSONObject {
        if (!Config.configured) throw AccountException("The Swift Cipher account server is not set up yet.", "not_configured")
        if (auth) ensureFreshToken()
        val conn = (URL(Config.SUPABASE_URL + path).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15000
            readTimeout = 30000
            setRequestProperty("apikey", Config.SUPABASE_ANON_KEY)
            setRequestProperty("Content-Type", "application/json")
            if (auth) {
                setRequestProperty("Authorization", "Bearer ${prefs().getString("access_token", "")}")
            } else if (isJwt(Config.SUPABASE_ANON_KEY)) {
                // Only the legacy "anon" key (a JWT) may also go in Authorization. New publishable keys
                // (sb_publishable_...) are rejected there, so before sign-in they go in apikey only.
                setRequestProperty("Authorization", "Bearer ${Config.SUPABASE_ANON_KEY}")
            }
            doOutput = true
        }
        val code: Int
        val text: String
        try {
            conn.outputStream.use { it.write((body ?: JSONObject()).toString().toByteArray()) }
            code = conn.responseCode
            text = (if (code < 400) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty()
        } catch (e: java.io.IOException) {
            throw AccountException("Can't reach the Swift Cipher server. Check your internet connection.", "network")
        } finally {
            conn.disconnect()
        }
        val parsed = runCatching { JSONObject(text) }.getOrNull()
        // The server always answers in JSON. Anything else (e.g. a hotel/airport Wi-Fi login page) is not it.
        if (code < 400 && text.isNotBlank() && parsed == null) {
            throw AccountException("Can't reach the Swift Cipher server. Check your internet connection.", "network")
        }
        val json = parsed ?: JSONObject()
        if (code == 401 && auth) {
            if (!retried) { prefs().edit().putLong("expires_at", 0).apply(); return call(path, body, auth, true) }
            clearSession()
            throw AccountException("Your session has expired. Please sign in again.", "signed_out")
        }
        if (code >= 400) {
            val msg = listOf("msg", "message", "error_description", "error").map { json.optString(it) }.firstOrNull { it.isNotEmpty() }
            val reason = json.optString("error_code").ifEmpty { (json.opt("code") as? String).orEmpty() }.ifEmpty { null }
            throw AccountException(msg ?: "Server error ($code)", "server", status = code, reason = reason)
        }
        return json
    }

    private fun isJwt(key: String) = Regex("^eyJ[\\w-]*\\.[\\w-]+\\.[\\w-]+$").matches(key)

    // Synchronized: each refresh token works only once, so two renewals must not run at the same time.
    @Synchronized
    private fun ensureFreshToken() {
        val p = prefs()
        val refresh = p.getString("refresh_token", null) ?: throw AccountException("Please sign in first.", "signed_out")
        if (p.getLong("expires_at", 0) * 1000 - System.currentTimeMillis() > 60_000) return
        val conn = (URL("${Config.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 15000
            setRequestProperty("apikey", Config.SUPABASE_ANON_KEY)
            setRequestProperty("Content-Type", "application/json")
            doOutput = true
        }
        try {
            conn.outputStream.use { it.write(JSONObject().put("refresh_token", refresh).toString().toByteArray()) }
            val code = conn.responseCode
            if (code == 400 || code == 401 || code == 403) {
                // The sign-in itself is no longer valid (signed out elsewhere, or removed by the server).
                clearSession()
                throw AccountException("Your session has expired. Please sign in again.", "signed_out")
            }
            if (code >= 400) {
                // Server busy or down: keep the sign-in and let the user try again.
                throw AccountException("The Swift Cipher server is busy ($code). Please try again in a moment.", "server")
            }
            // Not the server's answer (e.g. a Wi-Fi login page): keep the sign-in, report a network problem.
            val session = runCatching { JSONObject(conn.inputStream.bufferedReader().use { it.readText() }) }.getOrNull()
                ?.takeIf { it.optString("access_token").isNotEmpty() && it.optString("refresh_token").isNotEmpty() }
                ?: throw AccountException("Can't reach the Swift Cipher server. Check your internet connection.", "network")
            saveSession(session)
        } catch (e: java.io.IOException) {
            throw AccountException("Can't reach the Swift Cipher server. Check your internet connection.", "network")
        } finally {
            conn.disconnect()
        }
    }

    private fun saveSession(s: JSONObject) {
        // Time the token by the phone's own clock (expires_in), so a phone clock that is wrong
        // doesn't make a fresh token look expired, or an expired one look fresh.
        val expiresIn = s.optLong("expires_in")
        val expiresAt = if (expiresIn > 0) System.currentTimeMillis() / 1000 + expiresIn else s.optLong("expires_at")
        prefs().edit()
            .putString("access_token", s.optString("access_token"))
            .putString("refresh_token", s.optString("refresh_token"))
            .putLong("expires_at", expiresAt)
            .putString("email", s.optJSONObject("user")?.optString("email") ?: prefs().getString("email", ""))
            .apply()
    }

    private fun clearSession() {
        prefs().edit().clear().apply()
        status = null
    }

    private fun rpc(fn: String, args: JSONObject, auth: Boolean = true) = call("/rest/v1/rpc/$fn", args, auth)

    private fun registerDevice(): JSONObject {
        fun base() = JSONObject()
            .put("p_device_id", deviceId)
            .put("p_mac_hash", JSONObject.NULL)
            .put("p_hw_hash", hwHash ?: JSONObject.NULL)
            .put("p_platform", "android")
            .put("p_label", "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
        return rpcCompat("register_device", base().put("p_check", check), base())
    }

    /** A server without the 2026-12-31 update doesn't know the new argument (404): then call without it. */
    @Volatile private var oldServer = false
    private fun rpcCompat(fn: String, args: JSONObject, oldArgs: JSONObject, auth: Boolean = true): JSONObject {
        if (!oldServer) {
            try { return rpc(fn, args, auth) } catch (e: AccountException) {
                if (!(e.status == 404 && (e.reason == "PGRST202" || e.message.orEmpty().contains("function", true)))) throw e
                oldServer = true
            }
        }
        return rpc(fn, oldArgs, auth)
    }

    // ---------- public API ----------

    private val NOT_OPEN = "Sign-up is not open yet. Please try again later or contact Swift Cipher support."
    private const val MIN_PASSWORD = 6   // Supabase's default minimum

    private fun cleanEmail(raw: String): String {
        val email = raw.trim().lowercase()
        if (!Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$").matches(email)) throw AccountException("Enter a valid email address.", "bad_email")
        return email
    }

    private fun checkNewPassword(password: String) {
        if (password.length < MIN_PASSWORD) throw AccountException("Choose a password with at least $MIN_PASSWORD characters.", "weak_password")
    }

    private fun ownerHint(): JSONObject = rpc("device_owner_hint", JSONObject()
        .put("p_device_id", deviceId).put("p_mac_hash", JSONObject.NULL).put("p_hw_hash", hwHash ?: JSONObject.NULL), auth = false)

    /** The (masked) email that used this phone's free downloads, or null. Used to open on "Sign in". */
    suspend fun deviceOwner(): String? = withContext(Dispatchers.IO) {
        runCatching { ownerHint() }.getOrNull()?.takeIf { it.optBoolean("registered") }?.optString("email")
    }

    /** Plain-language messages for Supabase sign-in / sign-up errors. */
    private fun authError(e: AccountException): AccountException {
        if (e.code != "server") return e   // network problems keep their own message
        val m = e.message.orEmpty()
        return when {
            e.reason == "invalid_credentials" || m.contains("invalid login credentials", true) ->
                AccountException("Wrong email or password.", "bad_login")
            e.reason == "email_not_confirmed" || m.contains("not confirmed", true) -> AccountException(NOT_OPEN, "confirm_email_on")
            e.reason == "signup_disabled" || m.contains("signups not allowed", true) -> AccountException(NOT_OPEN, "signup_disabled")
            e.reason == "weak_password" || m.contains("password should", true) -> AccountException(m, "weak_password")
            e.reason == "email_address_invalid" || Regex("email address .* is invalid", RegexOption.IGNORE_CASE).containsMatchIn(m) ->
                AccountException("That email address isn't accepted. Please use your real email address.", "bad_email")
            e.status == 429 -> AccountException("Too many attempts. Please wait a few minutes and try again.", "rate_limited")
            else -> e
        }
    }

    /** New account: email + password. No email code: the person is signed in straight away. */
    suspend fun signUp(rawEmail: String, password: String): AccountStatus = withContext(Dispatchers.IO) {
        val email = cleanEmail(rawEmail)
        checkNewPassword(password)
        val session = try {
            call("/auth/v1/signup", JSONObject().put("email", email).put("password", password), auth = false)
        } catch (e: AccountException) {
            if (e.reason == "user_already_exists" || Regex("already (registered|exists)", RegexOption.IGNORE_CASE).containsMatchIn(e.message.orEmpty())) {
                throw AccountException("This email already has a Swift Cipher account. Sign in instead.", "email_taken")
            }
            throw authError(e)
        }
        // No session means "Confirm email" is still switched on in Supabase (see SETUP-PAYMENTS.md).
        if (session.optString("access_token").isEmpty()) throw AccountException(NOT_OPEN, "confirm_email_on")
        finishSignIn(session)
    }

    /** Existing account: email + password. */
    suspend fun signIn(rawEmail: String, password: String): AccountStatus = withContext(Dispatchers.IO) {
        val email = cleanEmail(rawEmail)
        if (password.isEmpty()) throw AccountException("Enter your password.", "bad_password")
        val session = try {
            call("/auth/v1/token?grant_type=password", JSONObject().put("email", email).put("password", password), auth = false)
        } catch (e: AccountException) {
            throw authError(e)
        }
        finishSignIn(session)
    }

    /** Forgotten password: sets a new one, but only on a phone registered to that email. */
    suspend fun resetPassword(rawEmail: String, password: String): AccountStatus = withContext(Dispatchers.IO) {
        val email = cleanEmail(rawEmail)
        checkNewPassword(password)
        val r = rpc("reset_password_on_device", JSONObject()
            .put("p_email", email).put("p_device_id", deviceId).put("p_new_password", password), auth = false)
        if (!r.optBoolean("ok")) {
            throw AccountException(r.optString("message").ifEmpty { "Could not change the password." }, r.optString("error").ifEmpty { "reset_failed" })
        }
        signIn(email, password)
    }

    /** Keeps the sign-in and ties this phone to the account. */
    private fun finishSignIn(session: JSONObject): AccountStatus {
        saveSession(session)
        val r = registerDevice()
        if (!r.optBoolean("ok")) {
            clearSession()
            if (r.optString("error") == "too_many_devices") throw AccountException(r.optString("message"), "too_many_devices")
            val owner = r.optString("registered_email")
            throw AccountException(takenMessage(owner), "device_taken", owner)
        }
        return AccountStatus.from(r).also { status = it }
    }

    suspend fun refresh(): AccountStatus? = withContext(Dispatchers.IO) {
        if (!signedIn) return@withContext null
        var r = rpc("get_status", JSONObject().put("p_device_id", deviceId))
        if (!r.optBoolean("ok") && r.optString("error") == "device_not_registered") {
            r = registerDevice()
            if (!r.optBoolean("ok")) {
                clearSession()
                if (r.optString("error") == "too_many_devices") throw AccountException(r.optString("message"), "too_many_devices")
                throw AccountException(takenMessage(r.optString("registered_email")), "device_taken")
            }
        }
        AccountStatus.from(r).also { status = it }
    }

    data class Use(val id: Long, val free: Boolean, val units: Int)

    /** Uses free downloads (one per video) or checks the subscription. Throws "limit_reached" / "not_enough_free". */
    suspend fun consume(kind: String, url: String, units: Int = 1): Use = withContext(Dispatchers.IO) {
        val r = rpc("consume_use", JSONObject().put("p_device_id", deviceId).put("p_kind", kind).put("p_url", url).put("p_units", units))
        if (r.has("email")) status = AccountStatus.from(r)
        if (!r.optBoolean("ok")) {
            val err = r.optString("error")
            // reason "device_trial_used": another account already used this phone's free downloads.
            if (err == "limit_reached") throw AccountException(
                r.optString("message").ifEmpty { "You've used your ${Config.FREE_DOWNLOADS} free downloads." },
                "limit_reached", reason = r.optString("reason").ifEmpty { null })
            if (err == "not_enough_free") throw AccountException(r.optString("message"), err)
            if (err == "device_not_registered") refresh()
            throw AccountException("Could not start the download. Please try again.", err)
        }
        Use(r.optLong("use_id"), !r.optBoolean("subscribed"), units)
    }

    /** Gives a free download back after a failed or cancelled download. */
    suspend fun refund(useId: Long) = withContext(Dispatchers.IO) {
        runCatching {
            val r = rpc("refund_use", JSONObject().put("p_use_id", useId))
            if (r.has("email")) status = AccountStatus.from(r)
        }
    }

    /** Two-letter country (e.g. "NG") from the SIM, then the mobile network, then the phone's language setting. */
    fun country(): String {
        val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as? android.telephony.TelephonyManager
        val fromPhone = listOfNotNull(tm?.simCountryIso, tm?.networkCountryIso).firstOrNull { it.length == 2 }
        return (fromPhone ?: java.util.Locale.getDefault().country).uppercase(java.util.Locale.ROOT)
    }

    data class Price(val currency: String, val amount: Double, val label: String)

    /** Nigeria pays in naira, everyone else in US dollars. */
    fun price(): Price {
        val currency = if (country() == "NG") "NGN" else "USD"
        val fallback = if (currency == "NGN") Config.PRICE_NGN else Config.PRICE_USD
        val amount = status?.prices?.get(currency)?.takeIf { !it.isNaN() } ?: fallback
        val label = if (currency == "NGN") "₦" + java.text.NumberFormat.getIntegerInstance(java.util.Locale.US).format(amount)
                    else "\$" + String.format(java.util.Locale.US, "%.2f", amount)
        return Price(currency, amount, label)
    }

    /** Creates a Flutterwave checkout and returns its link. */
    suspend fun paymentLink(): String = withContext(Dispatchers.IO) {
        val r = call("/functions/v1/create-payment", JSONObject().put("device_id", deviceId).put("country", country()), auth = true)
        val link = r.optString("link")
        if (!Regex("^https://([a-z0-9-]+\\.)*flutterwave\\.com/", RegexOption.IGNORE_CASE).containsMatchIn(link)) {
            throw AccountException("Could not start the payment. Please try again.", "payment")
        }
        link
    }

    /**
     * "I have paid": the server asks Flutterwave directly about this account's recent checkouts (in case
     * Flutterwave's payment notice is slow or lost) and turns Premium on for any that really succeeded.
     * Returns how many were credited (0 if none, or if the check isn't available).
     */
    suspend fun verifyPayments(): Int = withContext(Dispatchers.IO) {
        runCatching { call("/functions/v1/check-payment", JSONObject(), auth = true).optInt("applied", 0) }.getOrDefault(0)
    }

    suspend fun signOut() = withContext(Dispatchers.IO) {
        runCatching { if (signedIn) call("/auth/v1/logout", JSONObject(), auth = true) }
        clearSession()
    }
}
