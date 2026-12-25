package com.swiftcipher.app

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.swiftcipher.app.databinding.ItemDownloadBinding
import com.google.android.material.button.MaterialButton
import com.google.android.material.color.MaterialColors
import java.text.DateFormat
import java.util.Date

class DownloadAdapter(
    private val onPlay: (DownloadItem) -> Unit,
    private val onShare: (DownloadItem) -> Unit,
    private val onRemove: (DownloadItem) -> Unit,
    private val onCancel: (DownloadItem) -> Unit,
    private val onRetry: (DownloadItem) -> Unit,
) : ListAdapter<DownloadItem, DownloadAdapter.VH>(Diff) {

    class VH(val b: ItemDownloadBinding) : RecyclerView.ViewHolder(b.root) {
        var thumbUrl: String? = null
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
        VH(ItemDownloadBinding.inflate(LayoutInflater.from(parent.context), parent, false))

    override fun onBindViewHolder(h: VH, position: Int) {
        val item = getItem(position)
        val b = h.b
        val ctx = b.root.context

        b.title.text = item.title
        if (h.thumbUrl != item.thumbnail) {
            h.thumbUrl = item.thumbnail
            b.thumb.load(item.thumbnail.ifEmpty { null }) { crossfade(true) }
        }

        val secondary = MaterialColors.getColor(b.status, android.R.attr.textColorSecondary)
        b.status.setTextColor(secondary)
        listOf(b.btn1, b.btn2, b.btn3).forEach { it.visibility = View.GONE }

        when (item.status) {
            Status.QUEUED, Status.RUNNING, Status.PROCESSING -> {
                b.status.text = item.detail.ifEmpty { "Waiting…" }
                val indeterminate = item.status != Status.RUNNING || item.percent < 0 || item.percent >= 100
                setProgress(b, indeterminate, item.percent)
                b.btn1.show("Cancel") { onCancel(item) }
            }
            Status.DONE -> {
                b.progress.visibility = View.GONE
                val parts = mutableListOf(
                    if (item.kind == "audio") "MP3" else if (item.quality > 0) "${item.quality}p MP4" else "MP4"
                )
                if (item.uris.size > 1) parts += "${item.uris.size} files"
                if (item.site.isNotEmpty()) parts += item.site
                parts += DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(item.date))
                b.status.text = "✓ " + parts.joinToString(" · ")
                b.status.setTextColor(MaterialColors.getColor(b.status, androidx.appcompat.R.attr.colorPrimary))
                if (item.uris.size == 1) b.btn1.show("Play") { onPlay(item) }
                b.btn2.show("Share") { onShare(item) }
                b.btn3.show("Remove") { onRemove(item) }
            }
            Status.FAILED, Status.CANCELLED -> {
                b.progress.visibility = View.GONE
                if (item.status == Status.FAILED) {
                    b.status.text = item.error
                    b.status.setTextColor(MaterialColors.getColor(b.status, androidx.appcompat.R.attr.colorError))
                } else {
                    b.status.text = "Cancelled"
                }
                b.btn1.show("Retry") { onRetry(item) }
                b.btn2.show("Dismiss") { onRemove(item) }
            }
        }
        b.root.contentDescription = "${item.title}. ${b.status.text}"
    }

    private fun setProgress(b: ItemDownloadBinding, indeterminate: Boolean, percent: Float) {
        val p = b.progress
        if (p.isIndeterminate != indeterminate) {
            // The indicator must be hidden while switching modes.
            p.visibility = View.INVISIBLE
            p.isIndeterminate = indeterminate
        }
        if (!indeterminate) p.setProgressCompat(percent.toInt().coerceIn(0, 100), true)
        p.visibility = View.VISIBLE
    }

    private fun MaterialButton.show(label: String, action: () -> Unit) {
        text = label
        visibility = View.VISIBLE
        setOnClickListener { action() }
    }

    object Diff : DiffUtil.ItemCallback<DownloadItem>() {
        override fun areItemsTheSame(a: DownloadItem, b: DownloadItem) = a.id == b.id
        override fun areContentsTheSame(a: DownloadItem, b: DownloadItem) = a == b
    }
}
