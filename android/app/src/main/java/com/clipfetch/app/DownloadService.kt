package com.clipfetch.app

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
    private var lastNotify = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CANCEL -> intent.getStringExtra(EXTRA_ID)?.let { cancel(it) }
            ACTION_START -> intent.getStringExtra(EXTRA_ID)?.let { id ->
                goForeground()
                activeJobs.incrementAndGet()
                scope.launch {
                    try {
                        slots.withPermit { if (id !in cancelled) run(id) }
                    } finally {
                        if (activeJobs.decrementAndGet() == 0) stopWhenIdle()
                    }
                }
            }
        }
        if (activeJobs.get() == 0) stopWhenIdle()
        return START_NOT_STICKY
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
            work.deleteRecursively()
            notifyProgress(force = true)
        }
    }

    private fun buildRequest(item: DownloadItem, work: File): YoutubeDLRequest {
        val r = YoutubeDLRequest(item.url)
            .addOption("--newline")
            .addOption("--progress")
            .addOption("--no-simulate")
            .addOption("--no-mtime")
            .addOption("--no-warnings")
            .addOption("--color", "no_color")
            .addOption("-P", work.absolutePath)
            .addOption("--progress-template",
                "download:$PROGRESS_TAG%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.playlist_autonumber)s|%(info.playlist_count)s")
            .addOption("--print", "after_move:$DONE_TAG%(filepath)s")

        if (item.playlist) {
            r.addOption("--yes-playlist")
            r.addOption("-o", "%(playlist_title).80B/%(playlist_index)03d - %(title).100B.%(ext)s")
        } else {
            r.addOption("--no-playlist")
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
        private const val PROGRESS_TAG = "[CF]"
        private const val DONE_TAG = "[CFDONE]"

        fun start(context: Context, item: DownloadItem) {
            Downloads.add(item)
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_START).putExtra(EXTRA_ID, item.id)
            ContextCompat.startForegroundService(context, i)
        }

        fun cancel(context: Context, id: String) {
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_CANCEL).putExtra(EXTRA_ID, id)
            context.startService(i)
        }
    }
}
