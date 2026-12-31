package com.swiftcipher.app

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.recyclerview.widget.LinearLayoutManager
import coil.load
import com.swiftcipher.app.databinding.ActivityMainBinding
import com.google.android.material.color.MaterialColors
import com.google.android.material.snackbar.Snackbar
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {
    private lateinit var b: ActivityMainBinding
    private var current: MediaInfo? = null
    private var kind = "video"
    private var qualityOptions: List<Pair<String, Int>> = emptyList()
    private var selectedQuality = 0
    private var afterPermission: (() -> Unit)? = null

    private val adapter = DownloadAdapter(
        onPlay = ::play,
        onShare = ::share,
        onRemove = { Downloads.remove(it.id) },
        onCancel = { DownloadService.cancel(this, it.id) },
        onRetry = { item ->
            Downloads.remove(item.id)
            b.urlInput.setText(item.url)
            fetch()
        },
    )

    // Asked once, before the first download: progress notifications (Android 13+).
    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            afterPermission?.invoke(); afterPermission = null
        }

    // Android 9 and older need storage permission to save into Downloads.
    private val storagePermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) { afterPermission?.invoke() } else message("Storage permission is needed to save downloads.")
            afterPermission = null
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        b = ActivityMainBinding.inflate(layoutInflater)
        setContentView(b.root)

        // Keep content clear of the status bar, navigation bar and keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(b.root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        b.list.layoutManager = LinearLayoutManager(this)
        b.list.adapter = adapter
        b.list.itemAnimator = null

        b.fetchBtn.setOnClickListener { fetch() }
        b.urlInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO) { fetch(); true } else false
        }
        b.pasteBtn.setOnClickListener { pasteFromClipboard() }
        // A link pasted into the box (long-press → Paste) is looked up straight away, no button needed.
        b.urlInput.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                if (count - before >= 8 && extractUrl(s?.toString().orEmpty()) != null) b.urlInput.post { if (b.fetchBtn.isEnabled) fetch() } // skip if already looking it up
            }
        })
        b.kindToggle.addOnButtonCheckedListener { _, id, checked ->
            if (checked) setKind(if (id == b.btnAudio.id) "audio" else "video")
        }
        b.qualityInput.setOnItemClickListener { _, _, pos, _ ->
            selectedQuality = qualityOptions.getOrNull(pos)?.second ?: 0
        }
        b.downloadBtn.setOnClickListener { withPermissions { startDownload() } }
        b.clearBtn.setOnClickListener { Downloads.clearFinished() }
        b.updateBtn.setOnClickListener {
            b.updateBtn.isEnabled = false
            b.updateBtn.text = "Checking…"
            lifecycleScope.launch {
                val msg = Engine.updateNow(this@MainActivity)
                showEngineVersion()
                message(msg)
                b.updateBtn.isEnabled = true
                b.updateBtn.text = "Check for updates"
            }
        }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                Downloads.items.collect { items ->
                    adapter.submitList(items)
                    b.emptyText.isVisible = items.isEmpty()
                    b.clearBtn.isVisible = items.any { !it.active }
                }
            }
        }

        showEngineVersion()
        lifecycleScope.launch {
            Engine.updateIfDue(this@MainActivity)?.let { v ->
                showEngineVersion()
                message("Engine updated to $v")
            }
        }

        handleShare(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShare(intent)
    }

    /** "Share → Swift Cipher" from TikTok, YouTube, Instagram, etc. */
    private fun handleShare(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
        val url = extractUrl(text)
        if (url == null) { showHint("No link found in what was shared.", error = true); return }
        b.urlInput.setText(url)
        fetch()
    }

    private fun extractUrl(text: String): String? =
        Regex("https?://\\S+").find(text)?.value?.trimEnd('.', ',', ')', ']', '"', '\'')

    private fun pasteFromClipboard() {
        val cm = getSystemService(ClipboardManager::class.java)
        val text = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
        val url = text?.let { extractUrl(it) }
        if (url == null) { message("No link found on your clipboard. Copy a video link first."); return }
        b.urlInput.setText(url)
        fetch()
    }

    // ---------- fetching ----------

    private fun fetch() {
        val url = extractUrl(b.urlInput.text?.toString().orEmpty())
        if (url == null) {
            showHint("Paste a full link that starts with http:// or https://", error = true)
            return
        }
        hideKeyboard()
        current = null
        b.previewCard.isVisible = false
        b.fetchBtn.isEnabled = false
        b.loading.isVisible = true
        showHint("Getting video details…")

        lifecycleScope.launch {
            // Unknown sites take longer (the page is opened and searched for the video): say so.
            val slow = launch { kotlinx.coroutines.delay(7000); showHint("Still looking: opening the page to find the video…") }
            val result = Engine.fetchInfo(url)
            slow.cancel()
            b.fetchBtn.isEnabled = true
            b.loading.isVisible = false
            result.onSuccess { info ->
                b.hint.isVisible = false
                current = info
                showPreview(info)
            }.onFailure { e ->
                showHint(e.message ?: "Something went wrong.", error = true)
            }
        }
    }

    private fun showPreview(info: MediaInfo) {
        b.pvThumb.load(info.thumbnail.ifEmpty { null }) { crossfade(true) }
        b.pvDuration.text = if (info.isPlaylist) "${info.count} videos" else formatDuration(info.duration)
        b.pvDuration.isVisible = b.pvDuration.text.isNotEmpty()
        b.pvMeta.text = listOf(info.site, info.uploader).filter { it.isNotEmpty() }.joinToString(" · ")
        b.pvTitle.text = info.title

        val audioOnly = !info.isPlaylist && !info.hasVideo
        b.btnVideo.isEnabled = !audioOnly
        b.kindToggle.check(if (audioOnly) b.btnAudio.id else b.btnVideo.id)
        setKind(if (audioOnly) "audio" else "video")

        b.playlistCheck.isVisible = info.isPlaylist
        b.playlistCheck.isChecked = true
        b.playlistCheck.text = "Download all ${info.count} items (untick to get only the first one)"

        b.previewCard.isVisible = true
    }

    private fun setKind(k: String) {
        kind = k
        val info = current
        qualityOptions = if (k == "audio") {
            listOf("Best quality MP3" to 0)
        } else {
            val heights = when {
                info == null -> emptyList()
                info.heights.isNotEmpty() -> info.heights
                info.isPlaylist -> listOf(2160, 1440, 1080, 720, 480, 360)
                else -> emptyList()
            }
            listOf("Best available" to 0) + heights.map { qualityLabel(it) to it }
        }
        b.qualityInput.setSimpleItems(qualityOptions.map { it.first }.toTypedArray())
        // Default to 1080p (or the closest below it): good quality, sensible file size for mobile data.
        val default = if (k == "audio") qualityOptions.first()
        else qualityOptions.firstOrNull { it.second in 1..1080 } ?: qualityOptions.first()
        selectedQuality = default.second
        b.qualityInput.setText(default.first, false)
    }

    // ---------- downloading ----------

    private fun withPermissions(action: () -> Unit) {
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
        ) {
            afterPermission = action
            storagePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            return
        }
        val prefs = getSharedPreferences("ui", MODE_PRIVATE)
        if (Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean("askedNotif", false) &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            prefs.edit().putBoolean("askedNotif", true).apply()
            afterPermission = action
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        action()
    }

    // ---------- account ----------

    private var awaitingPayment = false
    private var expiryBeforePayment: String? = null

    override fun onResume() {
        super.onResume()
        if (!Account.signedIn) {
            startActivity(Intent(this, SignInActivity::class.java))
            return
        }
        renderAccount()
        lifecycleScope.launch {
            try {
                Account.refresh()
                renderAccount()
                if (awaitingPayment) checkPayment()
                else if (mustPay(Account.status) && promptedFor != Account.email) {
                    // Can't download anything (free downloads used, Premium ended, or another account used
                    // this phone's free downloads): show the payment window. Once per app start and account.
                    promptedFor = Account.email
                    // Paid, but left before Premium showed (or Flutterwave's notice was lost): check once first.
                    if (Account.verifyPayments() > 0) { Account.refresh(); renderAccount() }
                    if (mustPay(Account.status)) showPaywall(limitReached = true)
                    else Account.status?.takeIf { it.subscribed }?.let { message("Payment received. Premium is active until ${formatDate(it.subExpiresAt)}.") }
                }
                startAutoRefresh()
            } catch (e: AccountException) {
                if (e.code == "signed_out" || e.code == "device_taken") {
                    startActivity(Intent(this@MainActivity, SignInActivity::class.java))
                }
            }
        }
    }

    private fun renderAccount() {
        val s = Account.status
        b.acctCard.isVisible = Account.signedIn
        b.acctEmail.text = Account.email
        b.acctEmail.setOnClickListener { confirmSignOut() }
        b.subscribeBtn.setOnClickListener { showPaywall(limitReached = false) }
        if (s == null) { b.planText.text = "Checking your account…"; return }
        b.subscribeBtn.isVisible = true
        when {
            s.isAdmin -> { b.planText.text = "Admin · unlimited"; b.subscribeBtn.isVisible = false }
            s.suspended -> {
                b.planText.text = if (s.freeLeft > 0) "Premium stopped · ${s.freeLeft} free left" else "Premium stopped"
                b.subscribeBtn.isVisible = false
            }
            s.unlimited -> { b.planText.text = "Unlimited"; b.subscribeBtn.isVisible = false }
            s.subscribed -> {
                b.planText.text = "Premium · until ${formatDate(s.subExpiresAt)}"
                b.subscribeBtn.text = "Renew"
            }
            else -> {
                b.planText.text = when {
                    s.subExpiresAt != null && s.freeLeft == 0 -> "Premium ended ${formatDate(s.subExpiresAt)}"
                    s.deviceTrialUsed -> "No free downloads on this phone"
                    s.trialHold == "virtual" -> "No free downloads on emulators or rooted phones"
                    s.trialHold == "network" -> "No free downloads on this internet connection"
                    s.trialHold == "update" -> "Update Swift Cipher to get free downloads"
                    s.trialHold != null -> "Setting up free downloads…"
                    else -> "${s.freeLeft} of ${s.freeLimit} free downloads left"
                }
                b.subscribeBtn.text = if (s.subExpiresAt != null) "Renew" else "Go Premium"
            }
        }
    }

    // ---- keep the plan up to date by itself while the app is open ----
    // The server decides on every download, to the second. This only keeps the label honest:
    // re-check when Premium is due to end, and every 5 minutes.
    private var autoRefresh: kotlinx.coroutines.Job? = null
    private var promptedFor: String? = null      // account the payment window was shown for at start
    private var paywallDialog: androidx.appcompat.app.AlertDialog? = null

    /** Had Premium before, it has run out, and nothing else gives them downloads. */
    private fun isExpired(s: AccountStatus?) =
        s != null && s.subExpiresAt != null && !s.subscribed && !s.suspended && !s.isAdmin && !s.unlimited

    /** Nothing can be downloaded until a payment is made (Premium ended, or no free downloads left). */
    private fun mustPay(s: AccountStatus?) = s != null && (isExpired(s) || s.mustPay)

    private fun startAutoRefresh() {
        autoRefresh?.cancel()
        autoRefresh = lifecycleScope.launch {
            while (true) {
                val s = Account.status
                val untilEnd = if (s != null && s.subscribed && !s.unlimited && !s.isAdmin) {
                    val end = parseIso(s.subExpiresAt); val server = parseIso(s.serverTime)
                    val skew = if (server != null) System.currentTimeMillis() - server else 0L
                    end?.let { it + skew - System.currentTimeMillis() + 1500 }
                } else null
                kotlinx.coroutines.delay((untilEnd ?: Long.MAX_VALUE).coerceIn(1_000L, 5 * 60_000L))
                val before = Account.status
                val now = runCatching { Account.refresh() }.getOrNull() ?: continue
                renderAccount()
                if (before?.subscribed == true && !now.subscribed) {
                    // Premium just ran out: show the payment window at once.
                    if (now.suspended) message("Your Premium has been stopped.") else showPaywall(limitReached = true)
                } else if (before?.subscribed == false && now.subscribed) {
                    message(if (now.unlimited) "Unlimited downloads are now on." else "Premium is active until ${formatDate(now.subExpiresAt)}.")
                }
            }
        }
    }

    override fun onPause() {
        super.onPause()
        autoRefresh?.cancel()
    }

    private fun parseIso(iso: String?): Long? = runCatching {
        java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
            .parse(iso!!.substring(0, 19))!!.time
    }.getOrNull()

    // Works on Android 7+ (java.time needs Android 8).
    private fun formatDate(iso: String?): String = runCatching {
        val parser = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
        val date = parser.parse(iso!!.substring(0, 19))!!
        java.text.SimpleDateFormat("d MMM yyyy", java.util.Locale.getDefault()).format(date)
    }.getOrDefault(iso.orEmpty())

    private fun confirmSignOut() {
        com.google.android.material.dialog.MaterialAlertDialogBuilder(this)
            .setTitle("Sign out?")
            .setMessage("Signed in as ${Account.email}.\n\nThis phone's free downloads are not given again to another email: a new account here needs Premium.")
            .setPositiveButton("Sign out") { _, _ ->
                lifecycleScope.launch {
                    Account.signOut()
                    startActivity(Intent(this@MainActivity, SignInActivity::class.java))
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun showPaywall(limitReached: Boolean) {
        if (paywallDialog?.isShowing == true || isFinishing) return
        val s = Account.status
        if (s?.suspended == true) {
            com.google.android.material.dialog.MaterialAlertDialogBuilder(this)
                .setTitle("Premium stopped")
                .setMessage("Premium on this account was stopped by Swift Cipher. Please contact support.")
                .setPositiveButton("OK", null)
                .show()
            return
        }
        val intro = when {
            limitReached && s?.subExpiresAt != null -> "Your Premium ended on ${formatDate(s.subExpiresAt)}. Renew to keep downloading."
            limitReached && s?.deviceTrialUsed == true ->
                "The free downloads on this phone were already used by ${s.deviceOwner ?: "another account"}. Subscribe to download with this account."
            // No free trial yet (emulator / rooted phone, or too many new accounts on this connection): the server's words.
            limitReached && s?.trialHold != null && s.trialMessage != null -> s.trialMessage
            limitReached -> "You've used your ${Config.FREE_DOWNLOADS} free downloads. Subscribe to keep downloading."
            s?.subscribed == true -> "Premium is active until ${formatDate(s.subExpiresAt)}. Paying again adds 30 more days."
            else -> "Unlimited downloads for a month."
        }
        val price = Account.price()
        val methods = if (price.currency == "NGN") "Pay by card, bank transfer or USSD (Flutterwave)"
                      else "Pay by card: Visa, Mastercard and more (Flutterwave)"
        com.google.android.material.dialog.MaterialAlertDialogBuilder(this)
            .setTitle("Go Premium: ${price.label} / month")
            .setMessage("$intro\n\n• Unlimited downloads for 30 days\n• Up to 4K video, MP3 and whole playlists\n• $methods")
            .setPositiveButton("Subscribe for ${price.label}") { _, _ -> startPayment() }
            .setNegativeButton("Not now", null)
            .show()
            .also { paywallDialog = it }
    }

    private fun startPayment() {
        lifecycleScope.launch {
            try {
                val link = Account.paymentLink()
                expiryBeforePayment = Account.status?.subExpiresAt
                awaitingPayment = true
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)))
                message("Complete the payment in your browser, then come back to Swift Cipher.")
            } catch (e: AccountException) {
                message(e.message ?: "Could not start the payment.")
            }
        }
    }

    /** After returning from the browser: payments can take a minute, so check a few times. */
    private suspend fun checkPayment() {
        repeat(12) { i ->
            // Every 20 s (and straight away) also ask Flutterwave directly, in case its notice is slow or lost.
            if (i % 4 == 0) Account.verifyPayments()
            val s = runCatching { Account.refresh() }.getOrNull()
            renderAccount()
            if (s != null && s.subscribed && s.subExpiresAt != expiryBeforePayment) {
                awaitingPayment = false
                message("Payment received. Premium is active until ${formatDate(s.subExpiresAt)}.")
                return
            }
            kotlinx.coroutines.delay(5000)
        }
        awaitingPayment = false
        message("We haven't received the payment yet. If you paid, it will show within a few minutes.")
    }

    private fun startDownload() {
        val info = current ?: return
        b.downloadBtn.isEnabled = false
        lifecycleScope.launch {
            try {
                // Ask the server first: one free download per video, or checks the subscription.
                val playlist = info.isPlaylist && b.playlistCheck.isChecked
                val s = Account.status
                val units = if (!playlist) 1 else info.count.takeIf { it > 0 } ?: if (s?.subscribed == true) 1 else (s?.freeLeft ?: 1).coerceAtLeast(1)
                val use = Account.consume(if (playlist) "playlist" else kind, info.url, units)
                if (!launchDownload(info, use, playlist)) {
                    // Counted, but Android didn't let the download start: give the free download back.
                    if (use.id > 0) Account.refund(use.id)
                    message("The download didn't start. Please tap Download again.")
                }
                renderAccount()
            } catch (e: AccountException) {
                renderAccount()
                when (e.code) {
                    "limit_reached" -> showPaywall(limitReached = true)
                    "not_enough_free" -> { message(e.message ?: ""); showPaywall(limitReached = false) }
                    "signed_out" -> startActivity(Intent(this@MainActivity, SignInActivity::class.java))
                    else -> message(e.message ?: "Could not start the download.")
                }
            } finally {
                b.downloadBtn.isEnabled = true
            }
        }
    }

    /** False if Android refused to start the download (see DownloadService.start). */
    private fun launchDownload(info: MediaInfo, use: Account.Use, playlist: Boolean): Boolean {
        val item = DownloadItem(
            id = "${System.currentTimeMillis()}${(1000..9999).random()}",
            title = info.title,
            thumbnail = info.thumbnail,
            kind = kind,
            quality = if (kind == "audio") 0 else selectedQuality,
            site = info.site,
            url = info.url,
            playlist = playlist,
            useId = use.id,
            maxItems = if (use.free && playlist) use.units else 0,
            free = use.free,
            fetchUrl = info.fetchUrl,
            referer = info.referer,
            cookie = info.cookie,
        )
        if (!DownloadService.start(this, item)) return false
        current = null
        b.previewCard.isVisible = false
        b.urlInput.setText("")
        message("Download started. It continues even if you leave the app.")
        return true
    }

    private fun play(item: DownloadItem) {
        val uri = Uri.parse(item.uris.firstOrNull() ?: return)
        if (!MediaSaver.exists(this, uri)) { message("File was moved or deleted."); return }
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, item.mime.ifEmpty { "video/*" })
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try { startActivity(view) } catch (e: ActivityNotFoundException) { message("No app found to open this file.") }
    }

    private fun share(item: DownloadItem) {
        val uris = item.uris.map(Uri::parse).filter { MediaSaver.exists(this, it) }
        if (uris.isEmpty()) { message("File was moved or deleted."); return }
        val send = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
        }
        send.type = item.mime.ifEmpty { "video/*" }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        startActivity(Intent.createChooser(send, "Share"))
    }

    // ---------- helpers ----------

    private fun showEngineVersion() {
        b.engineText.text = "Engine: ${Engine.versionLabel(this)}"
    }

    private fun showHint(text: String, error: Boolean = false) {
        b.hint.text = text
        b.hint.setTextColor(
            MaterialColors.getColor(b.hint, if (error) androidx.appcompat.R.attr.colorError else android.R.attr.textColorSecondary)
        )
        b.hint.isVisible = true
    }

    private fun message(text: String) = Snackbar.make(b.root, text, Snackbar.LENGTH_LONG).show()

    private fun hideKeyboard() {
        getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(b.urlInput.windowToken, 0)
        b.urlInput.clearFocus()
    }

    private fun qualityLabel(h: Int) = when (h) {
        4320 -> "4320p (8K)"; 2160 -> "2160p (4K)"; 1440 -> "1440p (2K)"; else -> "${h}p"
    }

    private fun formatDuration(seconds: Long): String {
        if (seconds <= 0) return ""
        val h = seconds / 3600; val m = (seconds % 3600) / 60; val s = seconds % 60
        return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
    }
}
