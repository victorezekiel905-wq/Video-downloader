package com.clipfetch.app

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
import com.clipfetch.app.databinding.ActivityMainBinding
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

    /** "Share → ClipFetch" from TikTok, YouTube, Instagram, etc. */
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
            val result = Engine.fetchInfo(url)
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
        b.playlistCheck.text = "Download all ${info.count} items"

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

    private fun startDownload() {
        val info = current ?: return
        val item = DownloadItem(
            id = "${System.currentTimeMillis()}${(1000..9999).random()}",
            title = info.title,
            thumbnail = info.thumbnail,
            kind = kind,
            quality = if (kind == "audio") 0 else selectedQuality,
            site = info.site,
            url = info.url,
            playlist = info.isPlaylist && b.playlistCheck.isChecked,
        )
        DownloadService.start(this, item)
        current = null
        b.previewCard.isVisible = false
        b.urlInput.setText("")
        message("Download started. It continues even if you leave the app.")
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
