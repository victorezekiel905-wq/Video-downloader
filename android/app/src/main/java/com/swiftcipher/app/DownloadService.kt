package com.swiftcipher.app

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/**
 * Runs downloads as a foreground service so they keep going when the user leaves the app
 * or turns off the screen. Shows progress in the notification shade.
 */
class DownloadService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val slots = Semaphore(2)          // at most 2 downloads at once
    private val activeJobs = AtomicInteger(0)
    private val cancelled = java.util.Collections.synchronizedSet(HashSet<String>())
    // Downloads where some part (video, audio or a playlist item) fully downloaded: never refunded,
    // so cancelling after a video has finished downloading still counts as a free download.
    private val reachedFull = java.util.Collections.synchronizedSet(HashSet<String>())
    private var lastNotify = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CANCEL -> intent.getStringExtra(EXTRA_ID)?.let { cancel(it) }
            ACTION_START -> intent.getStringExtra(EXTRA_ID)?.let { id ->
                goForeground()
                activeJobs.incrementAndGet()
                startPremiumGuard()
                scope.launch {
                    try {
                        slots.withPermit { if (id !in cancelled) run(id) }
                    } finally {
                        // A failed or cancelled download gives the free download back.
                        Downloads.get(id)?.let { if (it.status != Status.DONE && it.useId > 0 && id !in reachedFull) Account.refund(it.useId) }
                        if (activeJobs.decrementAndGet() == 0) stopWhenIdle()
                    }
                }
            }
        }
        if (activeJobs.get() == 0) stopWhenIdle()
        return START_NOT_STICKY
    }

    // ---- Premium guard: stop Premium downloads the moment Premium ends (server clock) ----
    private var guard: kotlinx.coroutines.Job? = null

    private fun startPremiumGuard() {
        if (guard?.isActive == true) return
        guard = scope.launch {
            while (Downloads.items.value.any { it.active && !it.free }) {
                val s = Account.status
                val wait = if (s == null || !s.subscribed) 0L
                    else if (s.unlimited || s.isAdmin) 5 * 60_000L
                    else {
                        val end = iso(s.subExpiresAt); val server = iso(s.serverTime)
                        val skew = if (server != null) System.currentTimeMillis() - server else 0L
                        if (end == null) 5 * 60_000L else (end + skew - System.currentTimeMillis() + 500).coerceIn(0L, 5 * 60_000L)
                    }
                kotlinx.coroutines.delay(wait.coerceAtLeast(1000L))
                val now = runCatching { Account.refresh() }.getOrNull()
                val expired = if (now != null) !now.subscribed else {
                    val st = Account.status
                    val end = iso(st?.subExpiresAt)
                    st != null && !st.unlimited && !st.isAdmin && end != null && end < System.currentTimeMillis()
                }
                if (expired) {
                    Downloads.items.value.filter { it.active && !it.free }.forEach { cancel(it.id, "Premium ended") }
                    break
                }
            }
        }
    }

    private fun iso(s: String?): Long? = runCatching {
        java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
            .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }.parse(s!!.substring(0, 19))!!.time
    }.getOrNull()

    private fun cancel(id: String, reason: String) {
        cancel(id)
        Downloads.update(id) { it.copy(error = reason, detail = reason) }
    }

    private fun cancel(id: String) {
        cancelled += id
        YoutubeDL.getInstance().destroyProcessById(id)
        Downloads.update(id) { it.copy(status = Status.CANCELLED, detail = "") }
    }

    private suspend fun run(id: String) {
        val item = Downloads.get(id) ?: return
        val work = File(getExternalFilesDir(null) ?: filesDir, "work/$id").apply { mkdirs() }
        Downloads.update(id) { it.copy(status = Status.RUNNING, detail = "Starting…") }
        notifyProgress()

        try {
            Engine.awaitReady()
            val request = buildRequest(item, work)
            val response = YoutubeDL.getInstance().execute(request, id) { _, _, line ->
                onLine(id, line)
            }
            val files = response.out.lines()
                .filter { it.startsWith(DONE_TAG) }
                .map { File(it.removePrefix(DONE_TAG).trim()) }
                .filter { it.exists() }
                .ifEmpty { work.walkTopDown().filter { it.isFile && !it.name.endsWith(".part") }.toList() }

            if (files.isEmpty()) error("The download finished but no file was produced.")

            Downloads.update(id) { it.copy(status = Status.PROCESSING, detail = "Saving to Downloads…") }
            val uris = files.map { f ->
                val sub = f.parentFile?.takeIf { it != work }?.name   // playlist folder
                MediaSaver.save(this, f, sub).toString()
            }
            Downloads.update(id) {
                it.copy(status = Status.DONE, percent = 100f, detail = "", uris = uris,
                    mime = MediaSaver.mimeOf(files.first()), date = System.currentTimeMillis())
            }
            notifyDone(Downloads.get(id))
        } catch (e: YoutubeDL.CanceledException) {
            Downloads.update(id) { it.copy(status = Status.CANCELLED, detail = "") }
        } catch (e: Throwable) {
            if (id in cancelled) {
                Downloads.update(id) { it.copy(status = Status.CANCELLED, detail = "") }
            } else {
                Downloads.update(id) { it.copy(status = Status.FAILED, error = Engine.friendlyError(e.message), detail = "") }
            }
        } finally {
            if (work.walkTopDown().any { f ->
                    val n = f.name.lowercase()
                    f.isFile && f.length() > 0 && !n.contains(".part") && !n.endsWith(".ytdl") &&
                        !Regex("\\.(jpe?g|png|webp)$").containsMatchIn(n)
                }) reachedFull += id
            work.deleteRecursively()
            notifyProgress(force = true)
        }
    }

    private fun buildRequest(item: DownloadItem, work: File): YoutubeDLRequest {
        val r = YoutubeDLRequest(item.fetchUrl.ifEmpty { item.url })
        if (item.referer.isNotEmpty()) r.addOption("--referer", item.referer).addOption("--add-headers", "User-Agent:${Engine.BROWSER_UA}")
        if (item.cookie.isNotEmpty()) r.addOption("--add-headers", "Cookie:${item.cookie}")
        r.addOption("--newline")
            .addOption("--progress")
            .addOption("--no-simulate")
            .addOption("--no-mtime")
            .addOption("--no-warnings")
            // Fetch 8 pieces of the video at once (most sites send videos in pieces): much faster.
            .addOption("--concurrent-fragments", "8")
            .addOption("--color", "no_color")
            .addOption("-P", work.absolutePath)
            .addOption("--progress-template",
                "download:$PROGRESS_TAG%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.playlist_autonumber)s|%(info.playlist_count)s")
            .addOption("--print", "after_move:$DONE_TAG%(filepath)s")

        if (item.playlist) {
            r.addOption("--yes-playlist")
            if (item.maxItems > 0) r.addOption("--playlist-items", "1:${item.maxItems}")
            r.addOption("-o", "%(playlist_title).80B/%(playlist_index)03d - %(title).100B.%(ext)s")
        } else {
            // One video. "--no-playlist" alone isn't enough: on a link that is only a playlist (or a post with
            // several videos) it would still fetch them all, so "--playlist-items 1" keeps it to one.
            r.addOption("--no-playlist")
            r.addOption("--playlist-items", "1")
            r.addOption("-o", "%(title).120B [%(id)s].%(ext)s")
        }

        if (item.kind == "audio") {
            r.addOption("-f", "ba/b").addOption("-x")
                .addOption("--audio-format", "mp3").addOption("--audio-quality", "0")
                .addOption("--embed-thumbnail").addOption("--embed-metadata")
        } else {
            // Cap by real height (what the quality menu shows), so portrait videos get what was chosen.
            val q = item.quality
            if (q > 0) r.addOption("-f", "bv*[height<=$q]+ba/b[height<=$q]/bv*+ba/b")
            // Highest resolution first; among equals prefer MP4/M4A (plays in Gallery, WhatsApp, Status).
            r.addOption("-S", "res,ext:mp4:m4a").addOption("--merge-output-format", "mp4").addOption("--embed-metadata")
        }
        return r
    }

    private fun onLine(id: String, line: String) {
        if (!line.startsWith(PROGRESS_TAG)) return
        val p = line.removePrefix(PROGRESS_TAG).split("|").map { it.trim() }
        val pct = p.getOrNull(0)?.removeSuffix("%")?.toFloatOrNull() ?: return
        if (pct >= 100f) reachedFull += id
        val speed = p.getOrNull(1)?.takeUnless { it == "NA" || it == "Unknown" }.orEmpty()
        val eta = p.getOrNull(2)?.takeUnless { it == "NA" || it == "Unknown" }.orEmpty()
        val idx = p.getOrNull(3)?.toIntOrNull()
        val count = p.getOrNull(4)?.toIntOrNull()
        val prefix = if (idx != null && count != null && count > 1) "Item $idx of $count · " else ""
        val detail = if (pct >= 100f) "${prefix}Processing…"
        else prefix + listOf("%.1f%%".format(pct), speed, if (eta.isNotEmpty()) "$eta left" else "")
            .filter { it.isNotEmpty() }.joinToString(" · ")
        Downloads.update(id) { if (it.active) it.copy(percent = pct, detail = detail) else it }
        notifyProgress()
    }

    // ---------- notifications ----------

    private fun goForeground() {
        ServiceCompat.startForeground(
            this, NOTIF_ID, buildProgressNotification(),
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
        )
    }

    private fun openAppIntent(): PendingIntent = PendingIntent.getActivity(
        this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

    private fun buildProgressNotification(): Notification {
        val active = Downloads.items.value.filter { it.active }
        val first = active.firstOrNull()
        val b = NotificationCompat.Builder(this, App.CHANNEL_PROGRESS)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openAppIntent())
            .setContentTitle(if (active.size > 1) "Downloading ${active.size} items" else first?.title ?: "Preparing download…")
            .setContentText(first?.detail ?: "")
        if (first != null && first.percent >= 0) b.setProgress(100, first.percent.toInt(), false)
        else b.setProgress(0, 0, true)
        return b.build()
    }

    private fun notifyProgress(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastNotify < 700) return
        lastNotify = now
        if (Downloads.items.value.none { it.active }) return
        if (canNotify()) {
            @Suppress("MissingPermission")
            NotificationManagerCompat.from(this).notify(NOTIF_ID, buildProgressNotification())
        }
    }

    private fun notifyDone(item: DownloadItem?) {
        if (item == null || !canNotify()) return
        val n = NotificationCompat.Builder(this, App.CHANNEL_DONE)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setContentTitle("Download complete")
            .setContentText(item.title)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent())
            .build()
        @Suppress("MissingPermission")
        NotificationManagerCompat.from(this).notify(item.id.hashCode(), n)
    }

    private fun canNotify() = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) ==
        android.content.pm.PackageManager.PERMISSION_GRANTED

    private fun stopWhenIdle() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val ACTION_START = "start"
        private const val ACTION_CANCEL = "cancel"
        private const val EXTRA_ID = "id"
        private const val NOTIF_ID = 1001
        private const val PROGRESS_TAG = "[SC]"
        private const val DONE_TAG = "[CFDONE]"

        /** Returns false if Android refused to start it (Android 12+ refuses while Swift Cipher is in the background). */
        fun start(context: Context, item: DownloadItem): Boolean {
            Downloads.add(item)
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_START).putExtra(EXTRA_ID, item.id)
            return try {
                ContextCompat.startForegroundService(context, i)
                true
            } catch (e: Exception) {
                Downloads.update(item.id) {
                    it.copy(status = Status.FAILED, detail = "",
                        error = "The download didn't start because Swift Cipher was in the background. Please tap Download again.")
                }
                false
            }
        }

        fun cancel(context: Context, id: String) {
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_CANCEL).putExtra(EXTRA_ID, id)
            context.startService(i)
        }
    }
}
