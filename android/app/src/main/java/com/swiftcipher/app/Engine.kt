package com.swiftcipher.app

import android.content.Context
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLException
import com.yausername.youtubedl_android.YoutubeDLRequest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** Details of a pasted link, shown in the preview card. */
data class MediaInfo(
    val isPlaylist: Boolean,
    val title: String,
    val uploader: String,
    val duration: Long,
    val thumbnail: String,
    val site: String,
    val url: String,
    val heights: List<Int>,
    val hasVideo: Boolean,
    val count: Int,
    val fetchUrl: String = "", // video found inside the page (empty = download `url` directly)
    val referer: String = "",
    val cookie: String = "",   // cookies the page set, needed by some sites to hand over the video
)

/**
 * Wraps yt-dlp (1,000+ sites), Python, ffmpeg and QuickJS, all bundled by youtubedl-android
 * and run on the phone itself, so downloads use the user's own connection.
 */
object Engine {
    private val ready = CompletableDeferred<Unit>()
    private const val PREFS = "engine"
    private const val KEY_LAST_UPDATE = "lastUpdateCheck"

    /** Unpacks the engine on first launch (a few seconds), then is instant. */
    private lateinit var appContext: Context

    fun init(context: Context) {
        appContext = context.applicationContext
        try {
            YoutubeDL.getInstance().init(context)
            FFmpeg.getInstance().init(context)
            ready.complete(Unit)
        } catch (e: Throwable) {
            ready.completeExceptionally(e)
        }
    }

    suspend fun awaitReady() = ready.await()

    fun versionLabel(context: Context): String =
        YoutubeDL.getInstance().version(context) ?: "bundled"

    /** Sites change often; yt-dlp ships fixes every few weeks. Checks at most every 12 hours. */
    suspend fun updateIfDue(context: Context): String? = withContext(Dispatchers.IO) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val last = prefs.getLong(KEY_LAST_UPDATE, 0)
        if (System.currentTimeMillis() - last < 12 * 3600 * 1000L) return@withContext null
        runCatching {
            awaitReady()
            val status = YoutubeDL.getInstance().updateYoutubeDL(context, YoutubeDL.UpdateChannel.STABLE)
            prefs.edit().putLong(KEY_LAST_UPDATE, System.currentTimeMillis()).apply()
            if (status == YoutubeDL.UpdateStatus.DONE) versionLabel(context) else null
        }.getOrNull()
    }

    suspend fun updateNow(context: Context): String = withContext(Dispatchers.IO) {
        try {
            awaitReady()
            val status = YoutubeDL.getInstance().updateYoutubeDL(context, YoutubeDL.UpdateChannel.STABLE)
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putLong(KEY_LAST_UPDATE, System.currentTimeMillis()).apply()
            if (status == YoutubeDL.UpdateStatus.DONE) "Engine updated to ${versionLabel(context)}"
            else "Engine is up to date (${versionLabel(context)})"
        } catch (e: Exception) {
            "Could not check for updates. Check your internet connection."
        }
    }

    const val BROWSER_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36"
    private val HOPELESS = Regex("Failed to resolve|No address associated|Network is unreachable|DRM|is not a valid URL", RegexOption.IGNORE_CASE)
    const val NO_VIDEO = "We couldn't find a video on this page. Open the page, start the video playing, then copy the link from the address bar, or use the site's Share → Copy link button."

    private fun probe(url: String, referer: String? = null, cookie: String = ""): JSONObject {
        val request = YoutubeDLRequest(url)
            .addOption("-J")
            .addOption("--flat-playlist")
            .addOption("--no-playlist")
            .addOption("--no-warnings")
        if (referer != null) request.addOption("--referer", referer).addOption("--add-headers", "User-Agent:$BROWSER_UA")
        if (cookie.isNotEmpty()) request.addOption("--add-headers", "Cookie:$cookie")
        return JSONObject(YoutubeDL.getInstance().execute(request, null, null).out)
    }

    /**
     * yt-dlp knows 1,000+ sites by name and also reads ordinary pages. If it still can't handle a link,
     * Swift Cipher opens the page itself, finds the video files or players inside it (direct .mp4/.webm,
     * HLS .m3u8, DASH .mpd, og:video, <video>/<source>, embedded player frames) and downloads that,
     * sending the page as the referer like a browser would.
     */
    suspend fun fetchInfo(url: String): Result<MediaInfo> = withContext(Dispatchers.IO) {
        if (!Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(url))
            return@withContext Result.failure(Exception("That doesn't look like a valid link. It should start with http:// or https://"))
        try {
            awaitReady()
        } catch (e: Exception) {
            return@withContext Result.failure(Exception(friendlyError(e.message)))
        }
        val firstError = try {
            return@withContext Result.success(parse(probe(url), url))
        } catch (e: Exception) { e.message ?: "" }
        if (HOPELESS.containsMatchIn(firstError)) return@withContext Result.failure(Exception(friendlyError(firstError)))

        val page = Sniffer.sniff(url)
        for (c in page.media + page.frames) {
            try {
                val info = parse(probe(c, page.finalUrl), url)
                val generic = info.site.equals("generic", true)
                return@withContext Result.success(info.copy(
                    url = url, fetchUrl = c, referer = page.finalUrl,
                    title = if (generic && page.title.isNotEmpty()) page.title else info.title,
                    site = if (generic) (runCatching { java.net.URI(url).host.removePrefix("www.") }.getOrNull() ?: info.site) else info.site,
                ))
            } catch (_: Exception) { }
        }
        // Last resort: open the page in an invisible web view and catch the stream it actually plays.
        val cap = WebCapture.capture(appContext, url)
        for (c in cap.media) {
            try {
                val info = parse(probe(c, cap.finalUrl, cap.cookie), url)
                val generic = info.site.equals("generic", true)
                val title = page.title.ifEmpty { cap.title }
                return@withContext Result.success(info.copy(
                    url = url, fetchUrl = c, referer = cap.finalUrl, cookie = cap.cookie,
                    title = if (generic && title.isNotEmpty()) title else info.title,
                    site = if (generic) (runCatching { java.net.URI(url).host.removePrefix("www.") }.getOrNull() ?: info.site) else info.site,
                ))
            } catch (_: Exception) { }
        }
        val nothing = Regex("Unsupported URL|No video formats|Unable to extract|HTTP Error 40[34]", RegexOption.IGNORE_CASE)
        Result.failure(Exception(if (nothing.containsMatchIn(firstError)) NO_VIDEO else friendlyError(firstError)))
    }

    private fun parse(d: JSONObject, fallbackUrl: String): MediaInfo {
        val site = siteName(d.optString("extractor_key", d.optString("extractor", "")))
        if (d.optString("_type") == "playlist") {
            val entries = d.optJSONArray("entries") ?: JSONArray()
            var thumb = bestThumb(d)
            if (thumb.isEmpty()) {
                for (i in 0 until entries.length()) {
                    val e = entries.optJSONObject(i) ?: continue
                    thumb = bestThumb(e)
                    if (thumb.isNotEmpty()) break
                }
            }
            return MediaInfo(
                isPlaylist = true,
                title = d.optString("title").ifEmpty { "Playlist" },
                uploader = d.optString("uploader").ifEmpty { d.optString("channel") },
                duration = 0,
                thumbnail = thumb,
                site = site,
                url = d.optString("webpage_url").ifEmpty { fallbackUrl },
                heights = emptyList(),
                hasVideo = true,
                count = d.optInt("playlist_count", entries.length()),
            )
        }

        val formats = d.optJSONArray("formats") ?: JSONArray()
        val heights = sortedSetOf<Int>(compareByDescending { it })
        var anyVideo = false
        for (i in 0 until formats.length()) {
            val f = formats.optJSONObject(i) ?: continue
            val vcodec = f.optString("vcodec", "")
            if (vcodec != "none") anyVideo = true
            val h = f.optInt("height", 0)
            if (h > 0 && vcodec != "none") heights.add(h)
        }
        val topV = d.optString("vcodec", "")
        return MediaInfo(
            isPlaylist = false,
            title = d.optString("title").ifEmpty { d.optString("id", "Video") },
            uploader = listOf("uploader", "channel", "uploader_id").map { d.optString(it) }.firstOrNull { it.isNotEmpty() && it != "null" } ?: "",
            duration = d.optDouble("duration", 0.0).toLong(),
            thumbnail = bestThumb(d),
            site = site,
            url = d.optString("webpage_url").ifEmpty { fallbackUrl },
            heights = heights.toList(),
            hasVideo = heights.isNotEmpty() || (topV != "none" && anyVideo),
            count = 1,
        )
    }

    private fun bestThumb(d: JSONObject): String {
        val t = d.optString("thumbnail", "")
        if (t.startsWith("http")) return t
        val arr = d.optJSONArray("thumbnails") ?: return ""
        for (i in arr.length() - 1 downTo 0) {
            val u = arr.optJSONObject(i)?.optString("url", "") ?: ""
            if (u.startsWith("http")) return u
        }
        return ""
    }

    fun siteName(key: String): String = when (key) {
        "Youtube", "YoutubeTab" -> "YouTube"
        "Twitter" -> "X"
        "Soundcloud" -> "SoundCloud"
        else -> key.removeSuffix("Tab").removeSuffix("Playlist").removeSuffix("User")
    }

    /** Turns yt-dlp's technical errors into messages a normal user understands. */
    fun friendlyError(raw: String?): String {
        val s = raw ?: ""
        val rules = listOf(
            Regex("Unsupported URL", RegexOption.IGNORE_CASE) to NO_VIDEO,
            // Must come before the login rule: this message also mentions --cookies.
            Regex("confirm you.?re not a bot|Sign in to confirm", RegexOption.IGNORE_CASE) to "The site is temporarily limiting downloads. Wait a few minutes and try again.",
            Regex("Private video|This video is private|login required|requires authentication|authentication is required|logged.in|--cookies", RegexOption.IGNORE_CASE) to "This video is private, or the site requires you to be logged in to download it. That isn't supported yet.",
            Regex("Video unavailable|has been removed|not available|HTTP Error 404", RegexOption.IGNORE_CASE) to "This video is unavailable or has been removed.",
            Regex("not available in your country|geo.?restrict", RegexOption.IGNORE_CASE) to "This video isn't available in your country.",
            Regex("DRM", RegexOption.IGNORE_CASE) to "This video is copy-protected (DRM) and can't be downloaded.",
            Regex("Unable to download webpage|Failed to resolve|timed out|Network is unreachable|No address associated", RegexOption.IGNORE_CASE) to "Network problem. Check your internet connection and try again.",
            Regex("No space left", RegexOption.IGNORE_CASE) to "Your phone is out of storage space.",
        )
        for ((re, msg) in rules) if (re.containsMatchIn(s)) return msg
        val line = s.lines().lastOrNull { it.startsWith("ERROR:") }
        return line?.removePrefix("ERROR:")?.trim()?.replace(Regex("^\\[[^]]+]\\s*"), "")
            ?: "Something went wrong. Please try again."
    }
}
