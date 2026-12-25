package com.swiftcipher.app

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray
import org.json.JSONObject

enum class Status { QUEUED, RUNNING, PROCESSING, DONE, FAILED, CANCELLED }

data class DownloadItem(
    val id: String,
    val title: String,
    val thumbnail: String,
    val kind: String,          // "video" | "audio"
    val quality: Int,          // 0 = best
    val site: String,
    val url: String,
    val playlist: Boolean,
    val status: Status = Status.QUEUED,
    val percent: Float = -1f,
    val detail: String = "",
    val error: String = "",
    val uris: List<String> = emptyList(),
    val mime: String = "",
    val date: Long = System.currentTimeMillis(),
    val useId: Long = 0,       // server usage record; given back if the download fails or is cancelled
    val maxItems: Int = 0,     // free downloads: most playlist videos allowed (0 = no limit, Premium)
    val free: Boolean = false, // started with free downloads (not stopped when Premium ends)
    val fetchUrl: String = "", // video file found inside the page (empty = download `url` directly)
    val referer: String = "",  // page to send as referer when fetching `fetchUrl`
    val cookie: String = "",   // cookies the page set (some sites need them to hand over the video)
) {
    val active get() = status == Status.QUEUED || status == Status.RUNNING || status == Status.PROCESSING
}

/** Single source of truth for the downloads list; finished items are saved between launches. */
object Downloads {
    private const val PREFS = "downloads"
    private const val KEY = "history"
    private lateinit var appContext: Context

    private val _items = MutableStateFlow<List<DownloadItem>>(emptyList())
    val items: StateFlow<List<DownloadItem>> = _items

    fun load(context: Context) {
        appContext = context.applicationContext
        val raw = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null) ?: return
        val list = runCatching {
            val arr = JSONArray(raw)
            (0 until arr.length()).map { fromJson(arr.getJSONObject(it)) }
        }.getOrDefault(emptyList())
        _items.value = list
    }

    fun get(id: String) = _items.value.firstOrNull { it.id == id }

    fun add(item: DownloadItem) {
        _items.update { listOf(item) + it }
    }

    fun update(id: String, change: (DownloadItem) -> DownloadItem) {
        var finished = false
        _items.update { list ->
            list.map {
                if (it.id == id) change(it).also { n -> finished = !n.active } else it
            }
        }
        if (finished) persist()
    }

    fun remove(id: String) {
        _items.update { list -> list.filterNot { it.id == id } }
        persist()
    }

    fun clearFinished() {
        _items.update { list -> list.filter { it.active } }
        persist()
    }

    private fun persist() {
        val arr = JSONArray()
        _items.value.filter { it.status == Status.DONE }.take(300).forEach { arr.put(toJson(it)) }
        appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, arr.toString()).apply()
    }

    private fun toJson(i: DownloadItem) = JSONObject().apply {
        put("id", i.id); put("title", i.title); put("thumbnail", i.thumbnail); put("kind", i.kind)
        put("quality", i.quality); put("site", i.site); put("url", i.url); put("playlist", i.playlist)
        put("uris", JSONArray(i.uris)); put("mime", i.mime); put("date", i.date)
    }

    private fun fromJson(o: JSONObject): DownloadItem {
        val uris = o.optJSONArray("uris") ?: JSONArray()
        return DownloadItem(
            id = o.getString("id"),
            title = o.optString("title"),
            thumbnail = o.optString("thumbnail"),
            kind = o.optString("kind", "video"),
            quality = o.optInt("quality"),
            site = o.optString("site"),
            url = o.optString("url"),
            playlist = o.optBoolean("playlist"),
            status = Status.DONE,
            percent = 100f,
            uris = (0 until uris.length()).map { uris.getString(it) },
            mime = o.optString("mime"),
            date = o.optLong("date"),
        )
    }
}
