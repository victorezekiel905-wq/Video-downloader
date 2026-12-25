package com.swiftcipher.app

import android.annotation.SuppressLint
import android.content.Context
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/**
 * Last resort for links nothing else understands: open the page in an invisible web view, start the video
 * (muted) and catch the real video stream the page loads, like a person watching it. Handles players built by
 * scripts that leave no trace in the HTML. Pop-ups, file access and navigating away are refused.
 */
object WebCapture {
    data class Result(val media: List<String>, val title: String, val finalUrl: String, val cookie: String)

    private val MEDIA = Regex("\\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a)(\\?|#|$)|[?&]mime=(video|audio)", RegexOption.IGNORE_CASE)
    private val SKIP = Regex("\\.(ts|m4s|vtt|srt|jpg|jpeg|png|gif|webp|css|js)(\\?|$)", RegexOption.IGNORE_CASE)

    @SuppressLint("SetJavaScriptEnabled")
    suspend fun capture(context: Context, url: String): Result = withContext(Dispatchers.Main) {
        val found = LinkedHashMap<String, Int>()
        var lastFound = 0L
        var loaded = false
        val wv = WebView(context.applicationContext)
        try {
            wv.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                userAgentString = Engine.BROWSER_UA
                setSupportMultipleWindows(false)
                javaScriptCanOpenWindowsAutomatically = false
                allowFileAccess = false
                allowContentAccess = false
            }
            CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)
            wv.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    val u = request.url.toString()
                    if (u.startsWith("http") && MEDIA.containsMatchIn(u) && !SKIP.containsMatchIn(u)) {
                        val score = (if (Regex("\\.m3u8|\\.mpd", RegexOption.IGNORE_CASE).containsMatchIn(u)) 3000 else 1000) -
                            (if (Regex("\\b(ads?|preroll|promo|vast)\\b", RegexOption.IGNORE_CASE).containsMatchIn(u)) 5000 else 0)
                        synchronized(found) { found[u] = score; lastFound = System.currentTimeMillis() }
                    }
                    return null
                }
                // After the page has loaded, ad clicks can't take it away.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = loaded && request.isForMainFrame
                override fun onPageFinished(view: WebView, u: String) { loaded = true }
            }
            wv.setDownloadListener { _, _, _, _, _ -> }
            wv.loadUrl(url)
            val start = System.currentTimeMillis()
            var kicks = 0
            while (System.currentTimeMillis() - start < 25000) {
                val t = System.currentTimeMillis() - start
                if (kicks < 5 && t > kicks * 3000L + 1500) {
                    kicks++
                    wv.evaluateJavascript("""(function(){document.querySelectorAll('video,audio').forEach(function(v){try{v.muted=true;var p=v.play();if(p)p.catch(function(){})}catch(e){}});
                        var b=document.querySelector('[class*="play" i],[aria-label*="play" i],.vjs-big-play-button,.jw-icon-display,.plyr__control--overlaid');if(b)try{b.click()}catch(e){}})()""", null)
                }
                delay(500)
                val (n, last) = synchronized(found) { found.size to lastFound }
                if (n > 0 && System.currentTimeMillis() - last > 2500) break
            }
            val finalUrl = wv.url ?: url
            val media = synchronized(found) { found.entries.sortedByDescending { it.value }.map { it.key }.take(6) }
            Result(media, wv.title ?: "", finalUrl, CookieManager.getInstance().getCookie(finalUrl) ?: "")
        } catch (e: Exception) {
            Result(emptyList(), "", url, "")
        } finally {
            wv.stopLoading()
            wv.destroy()
        }
    }
}
