package com.swiftcipher.app

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL

/** Reads a web page like a browser and lists the video files and player frames inside it. */
object Sniffer {
    data class Page(val media: List<String>, val frames: List<String>, val title: String, val finalUrl: String)

    private const val MAX_BYTES = 5_000_000

    fun sniff(url: String): Page {
        var conn: HttpURLConnection? = null
        return try {
            var current = URL(url)
            // Follow redirects ourselves (HttpURLConnection won't switch between http and https).
            for (hop in 0 until 6) {
                conn = (current.openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 15000; readTimeout = 20000
                    setRequestProperty("User-Agent", Engine.BROWSER_UA)
                    setRequestProperty("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
                    setRequestProperty("Accept-Language", "en-US,en;q=0.9")
                }
                val code = conn.responseCode
                val loc = conn.getHeaderField("Location")
                if (code in 300..399 && loc != null) { current = URL(current, loc); conn.disconnect(); continue }
                break
            }
            val c = conn ?: return Page(emptyList(), emptyList(), "", url)
            val finalUrl = current.toString()
            val type = (c.contentType ?: "").lowercase()
            // The link itself is a media file.
            if (Regex("^(video|audio)/|mpegurl|dash\\+xml|octet-stream").containsMatchIn(type)) return Page(listOf(finalUrl), emptyList(), "", finalUrl)
            val stream = if (c.responseCode >= 400) c.errorStream else c.inputStream
            val out = ByteArrayOutputStream()
            stream?.use { s ->
                val buf = ByteArray(16384)
                while (out.size() < MAX_BYTES) { val n = s.read(buf); if (n < 0) break; out.write(buf, 0, n) }
            }
            extract(out.toString("UTF-8"), finalUrl)
        } catch (e: Exception) {
            Page(emptyList(), emptyList(), "", url)
        } finally {
            conn?.disconnect()
        }
    }

    fun extract(html: String, base: String): Page {
        val t = html.replace(Regex("\\\\u002F", RegexOption.IGNORE_CASE), "/").replace("\\/", "/").replace("&amp;", "&")
        fun abs(u: String): String? = try {
            val x = URL(URL(base), u.trim()).toString()
            if (x.startsWith("http://", true) || x.startsWith("https://", true)) x else null
        } catch (e: Exception) { null }
        val media = LinkedHashSet<String>(); val frames = LinkedHashSet<String>()
        val ogVideo = Regex("(?:property|name)=[\"'](?:og:video(?::secure_url|:url)?|twitter:player:stream)[\"']", RegexOption.IGNORE_CASE)
        val content = Regex("content=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)
        Regex("<meta\\b[^>]*>", RegexOption.IGNORE_CASE).findAll(t).forEach { m ->
            if (ogVideo.containsMatchIn(m.value)) content.find(m.value)?.let { abs(it.groupValues[1])?.let(media::add) }
        }
        Regex("<(?:video|source|audio)\\b[^>]*?\\s(?:src|data-src)=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).findAll(t)
            .forEach { abs(it.groupValues[1])?.let(media::add) }
        Regex("https?://[^\\s\"'<>()\\\\]+?\\.(?:mp4|m4v|mov|webm|mkv|m3u8|mpd|mp3|m4a)(?:\\?[^\\s\"'<>\\\\]*)?(?=[\"'\\s<>)\\\\]|$)", RegexOption.IGNORE_CASE)
            .findAll(t).forEach { media.add(it.value) }
        Regex("<iframe\\b[^>]*?\\s(?:src|data-src)=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).findAll(t)
            .forEach { abs(it.groupValues[1])?.let(frames::add) }
        val og = Regex("<meta\\b[^>]*property=[\"']og:title[\"'][^>]*content=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).find(t)?.groupValues?.get(1)
        val tt = Regex("<title[^>]*>([^<]{1,300})</title>", RegexOption.IGNORE_CASE).find(t)?.groupValues?.get(1)
        // Best first: streams (all qualities), then files with the biggest resolution in the name; ads last.
        fun score(u: String): Int {
            var s = if (Regex("\\.m3u8|\\.mpd", RegexOption.IGNORE_CASE).containsMatchIn(u)) 3000 else 0
            s += Regex("(\\d{3,4})p?").findAll(u).map { minOf(it.groupValues[1].toInt(), 2160) }.maxOrNull() ?: 0
            if (Regex("\\b(ads?|preroll|promo|banner|sprite|thumb|preview)\\b", RegexOption.IGNORE_CASE).containsMatchIn(u)) s -= 5000
            return s
        }
        return Page(media.sortedByDescending(::score).take(6), frames.take(4), (og ?: tt ?: "").trim(), base)
    }
}
