package dev.notesapp.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.graphics.drawable.AnimatedImageDrawable
import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Build
import android.widget.ImageView
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import dev.notesapp.core.WebmAlpha
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/**
 * Decodes Telegram `.webm` VP9+Alpha video stickers once via Android's `MediaCodec` (combining the color VP9 stream
 * and Matroska `BlockAdditional` VP9 alpha plane) into a disk-cached transparent Animated WebP (`VP8X`+`ANIM`+`ANMF`),
 * then plays it natively via `AnimatedImageDrawable` with full alpha transparency and zero black background.
 */
object WebmStickerRenderer {
    private val transcodeScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val transcodeGate = Semaphore(1)
    private val inFlightLock = Mutex()
    private val inFlight = mutableMapOf<String, CompletableDeferred<File?>>()

    private fun cacheDir(context: Context): File = File(context.cacheDir, "webm-awebp")

    /** Wipes transcoded WebM stickers from disk cache (called on vault lock and sign-out so E2EE stickers never linger on disk). */
    fun clearCache(context: Context) {
        runCatching { cacheDir(context).deleteRecursively() }
    }

    private fun cacheFile(context: Context, key: String, maxSide: Int): File {
        val safe = key.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        return File(cacheDir(context), "${safe}_${maxSide}.webp")
    }

    private fun trimCache(dir: File, maxFiles: Int = 500) {
        val files = dir.listFiles()?.filter { it.isFile && !it.name.endsWith(".tmp") } ?: return
        if (files.size <= maxFiles) return
        val drop = files.sortedBy { it.lastModified() }.take(files.size - maxFiles)
        for (f in drop) runCatching { f.delete() }
    }

    /** Returns a disk-cached transparent Animated WebP for `webmFile`, transcoding once on demand. */
    suspend fun animatedWebpFor(
        context: Context,
        cacheKey: String,
        webmFile: File,
        maxSide: Int = 180,
    ): File? {
        val target = cacheFile(context, cacheKey, maxSide)
        if (withContext(Dispatchers.IO) { target.isFile && target.length() > 32L }) return target

        val dedupKey = "$cacheKey:$maxSide"
        val (deferred, isOwner) = inFlightLock.withLock {
            val existing = inFlight[dedupKey]
            if (existing != null) existing to false
            else CompletableDeferred<File?>().also { inFlight[dedupKey] = it } to true
        }
        if (isOwner) {
            // Run owner transcode on an app-scoped coroutine so one tile scrolling off-screen never cancels shared waiters.
            transcodeScope.launch {
                var result: File? = null
                try {
                    result = transcodeGate.withPermit {
                        if (target.isFile && target.length() > 32L) return@withPermit target
                        val bytes = runCatching { webmFile.readBytes() }.getOrNull() ?: return@withPermit null
                        val awebp = transcodeWebmToAnimatedWebp(bytes, maxSide) ?: return@withPermit null
                        withContext(Dispatchers.IO) {
                            runCatching {
                                val dir = target.parentFile
                                dir?.mkdirs()
                                val tmp = File(dir, "${target.name}.${UUID.randomUUID()}.tmp")
                                tmp.writeBytes(awebp)
                                if (!tmp.renameTo(target)) {
                                    target.writeBytes(awebp)
                                    tmp.delete()
                                }
                                if (dir != null) trimCache(dir)
                                target
                            }.getOrNull()
                        }
                    }
                } finally {
                    withContext(NonCancellable) {
                        inFlightLock.withLock {
                            if (inFlight[dedupKey] === deferred) inFlight.remove(dedupKey)
                        }
                        deferred.complete(result)
                    }
                }
            }
        }
        return deferred.await()
    }

    /** Extracts a transparent frame-0 PNG from a VP9+Alpha WebM file (avoids `MediaMetadataRetriever`'s opaque black bg). */
    suspend fun extractTransparentFirstFramePng(webmFile: File, maxSide: Int = 180): ByteArray? =
        transcodeGate.withPermit {
            withContext(Dispatchers.Default) {
                val bytes = runCatching { webmFile.readBytes() }.getOrNull() ?: return@withContext null
                val parsed = WebmAlpha.parse(bytes) ?: return@withContext null
                if (!parsed.hasAlpha) return@withContext null
                val first = parsed.frames.firstOrNull { it.alphaPacket != null } ?: return@withContext null
                val colorFrames = decodeVp9Frames(parsed.width, parsed.height, listOf(0L to first.colorPacket), keepPts = setOf(0L), lumaOnly = false)
                val alphaFrames = decodeVp9Frames(parsed.width, parsed.height, listOf(0L to first.alphaPacket!!), keepPts = setOf(0L), lumaOnly = true)
                val c = colorFrames.firstOrNull() ?: return@withContext null
                val a = alphaFrames.firstOrNull() ?: return@withContext null
                val bmp = composeArgbBitmap(c, a, maxSide) ?: return@withContext null
                val out = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
                bmp.recycle()
                out.toByteArray()
            }
        }

    private data class DecodedYuv(
        val ptsUs: Long,
        val width: Int,
        val height: Int,
        val y: ByteArray,
        val u: ByteArray,
        val v: ByteArray,
        val uvWidth: Int,
        val uvHeight: Int,
    )

    private fun transcodeWebmToAnimatedWebp(webmBytes: ByteArray, maxSide: Int): ByteArray? {
        val parsed = WebmAlpha.parse(webmBytes) ?: return null
        if (!parsed.hasAlpha || parsed.width <= 0 || parsed.height <= 0) return null

        // Pre-compute the ~16 fps kept frames BEFORE decoding so dropped frames never allocate YUV buffers (cuts peak RAM ~4x).
        val keptIndices = ArrayList<Int>()
        var lastPts = -10_000L
        for (i in parsed.frames.indices) {
            if (parsed.frames[i].alphaPacket == null) continue
            val ptsMs = parsed.frames[i].ptsMs
            if (keptIndices.isEmpty() || ptsMs - lastPts >= 60L) {
                keptIndices.add(i)
                lastPts = ptsMs
                if (keptIndices.size >= 50) break
            }
        }
        if (keptIndices.isEmpty()) return null
        val keepPts = keptIndices.mapTo(HashSet(keptIndices.size)) { it * 1000L }

        val colorInputs = parsed.frames.mapIndexed { idx, f -> (idx * 1000L) to f.colorPacket }
        val alphaInputs = parsed.frames.mapIndexedNotNull { idx, f ->
            f.alphaPacket?.let { (idx * 1000L) to it }
        }
        if (alphaInputs.isEmpty()) return null

        val colorByPts = decodeVp9Frames(parsed.width, parsed.height, colorInputs, keepPts = keepPts, lumaOnly = false).associateBy { it.ptsUs }
        val alphaByPts = decodeVp9Frames(parsed.width, parsed.height, alphaInputs, keepPts = keepPts, lumaOnly = true).associateBy { it.ptsUs }
        if (colorByPts.isEmpty() || alphaByPts.isEmpty()) return null

        val finalIndices = keptIndices.filter { idx ->
            val ptsKey = idx * 1000L
            colorByPts.containsKey(ptsKey) && alphaByPts.containsKey(ptsKey)
        }
        if (finalIndices.isEmpty()) return null

        val compressFormat = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Bitmap.CompressFormat.WEBP_LOSSY
        } else {
            @Suppress("DEPRECATION")
            Bitmap.CompressFormat.WEBP
        }

        val encodedFrames = ArrayList<Pair<ByteArray, Int>>(finalIndices.size)
        var outW = 0
        var outH = 0
        for (pos in finalIndices.indices) {
            val idx = finalIndices[pos]
            val ptsKey = idx * 1000L
            val c = colorByPts[ptsKey] ?: continue
            val a = alphaByPts[ptsKey] ?: continue
            val bmp = composeArgbBitmap(c, a, maxSide) ?: continue
            outW = bmp.width
            outH = bmp.height
            val baos = ByteArrayOutputStream()
            val ok = bmp.compress(compressFormat, 78, baos)
            bmp.recycle()
            if (!ok) continue
            val durMs = if (pos + 1 < finalIndices.size) {
                (parsed.frames[finalIndices[pos + 1]].ptsMs - parsed.frames[idx].ptsMs).toInt().coerceIn(33, 2000)
            } else if (encodedFrames.isNotEmpty()) {
                encodedFrames.last().second
            } else {
                66
            }
            encodedFrames.add(baos.toByteArray() to durMs)
        }
        if (encodedFrames.isEmpty() || outW <= 0 || outH <= 0) return null
        return WebmAlpha.muxAnimatedWebp(outW, outH, encodedFrames)
    }

    /** Decodes a VP9 elementary stream sequentially using a single `MediaCodec` instance, retaining only `keepPts` frames. */
    private fun decodeVp9Frames(
        width: Int,
        height: Int,
        packets: List<Pair<Long, ByteArray>>,
        keepPts: Set<Long>,
        lumaOnly: Boolean,
    ): List<DecodedYuv> {
        if (packets.isEmpty()) return emptyList()
        val codec = runCatching { MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_VP9) }.getOrNull() ?: return emptyList()
        val out = ArrayList<DecodedYuv>(keepPts.size)
        try {
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_VP9, width, height)
            format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
            codec.configure(format, null, null, 0)
            codec.start()

            val info = MediaCodec.BufferInfo()
            var inIdx = 0
            var eosQueued = false
            var outputEos = false
            var stallLoops = 0

            while (!outputEos && stallLoops < 200) {
                if (!eosQueued) {
                    val bufIdx = codec.dequeueInputBuffer(10_000L)
                    if (bufIdx >= 0) {
                        if (inIdx < packets.size) {
                            val (ptsUs, data) = packets[inIdx++]
                            val buf = codec.getInputBuffer(bufIdx)
                            if (buf != null && buf.capacity() >= data.size) {
                                buf.clear()
                                buf.put(data)
                                codec.queueInputBuffer(bufIdx, 0, data.size, ptsUs, 0)
                            } else {
                                codec.queueInputBuffer(bufIdx, 0, 0, ptsUs, 0)
                            }
                        } else {
                            codec.queueInputBuffer(bufIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            eosQueued = true
                        }
                    }
                }

                val outIdx = codec.dequeueOutputBuffer(info, 10_000L)
                if (outIdx >= 0) {
                    stallLoops = 0
                    if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputEos = true
                    }
                    if (info.size > 0 && info.presentationTimeUs in keepPts) {
                        val img = runCatching { codec.getOutputImage(outIdx) }.getOrNull()
                        if (img != null) {
                            try {
                                extractYuv(img, info.presentationTimeUs, lumaOnly)?.let { out.add(it) }
                            } finally {
                                img.close()
                            }
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    stallLoops = 0
                } else if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                    stallLoops++
                }
            }
        } catch (_: Exception) {
            return emptyList()
        } finally {
            runCatching { codec.stop() }
            runCatching { codec.release() }
        }
        return out
    }

    private fun extractYuv(img: Image, ptsUs: Long, lumaOnly: Boolean): DecodedYuv? {
        val planes = img.planes
        if (planes.isEmpty() || (!lumaOnly && planes.size < 3)) return null
        val crop = img.cropRect
        val w = crop.width()
        val h = crop.height()
        if (w <= 0 || h <= 0) return null

        val yPlane = planes[0]
        val yBuf = yPlane.buffer
        val yRowStride = yPlane.rowStride
        val yPixStride = yPlane.pixelStride

        val yOut = ByteArray(w * h)
        var dst = 0
        for (row in 0 until h) {
            val srcRow = (crop.top + row) * yRowStride + crop.left * yPixStride
            if (yPixStride == 1) {
                yBuf.position(srcRow)
                yBuf.get(yOut, dst, w)
                dst += w
            } else {
                for (col in 0 until w) {
                    yOut[dst++] = yBuf.get(srcRow + col * yPixStride)
                }
            }
        }
        if (lumaOnly) {
            return DecodedYuv(ptsUs, w, h, yOut, ByteArray(0), ByteArray(0), 0, 0)
        }

        val uPlane = planes[1]
        val vPlane = planes[2]
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer
        val uRowStride = uPlane.rowStride
        val uPixStride = uPlane.pixelStride
        val vRowStride = vPlane.rowStride
        val vPixStride = vPlane.pixelStride

        val uvW = (w + 1) / 2
        val uvH = (h + 1) / 2
        val uOut = ByteArray(uvW * uvH)
        val vOut = ByteArray(uvW * uvH)
        var uvDst = 0
        val uvTop = crop.top / 2
        val uvLeft = crop.left / 2
        for (row in 0 until uvH) {
            val uRow = (uvTop + row) * uRowStride + uvLeft * uPixStride
            val vRow = (uvTop + row) * vRowStride + uvLeft * vPixStride
            for (col in 0 until uvW) {
                uOut[uvDst] = uBuf.get(uRow + col * uPixStride)
                vOut[uvDst] = vBuf.get(vRow + col * vPixStride)
                uvDst++
            }
        }
        return DecodedYuv(ptsUs, w, h, yOut, uOut, vOut, uvW, uvH)
    }

    /** Combines color YUV + alpha Y plane into a downscaled transparent ARGB_8888 Bitmap. */
    private fun composeArgbBitmap(color: DecodedYuv, alpha: DecodedYuv, maxSide: Int): Bitmap? {
        val srcW = color.width
        val srcH = color.height
        if (srcW <= 0 || srcH <= 0) return null
        val scale = minOf(1f, maxSide.toFloat() / maxOf(srcW, srcH).toFloat())
        val dstW = maxOf(1, (srcW * scale).toInt())
        val dstH = maxOf(1, (srcH * scale).toInt())
        val pixels = IntArray(dstW * dstH)

        var idx = 0
        for (dy in 0 until dstH) {
            val sy = minOf(srcH - 1, (dy * srcH) / dstH)
            val ay = minOf(alpha.height - 1, (dy * alpha.height) / dstH)
            val uvY = minOf(color.uvHeight - 1, sy / 2)
            val yRow = sy * srcW
            val aRow = ay * alpha.width
            val uvRow = uvY * color.uvWidth
            for (dx in 0 until dstW) {
                val sx = minOf(srcW - 1, (dx * srcW) / dstW)
                val ax = minOf(alpha.width - 1, (dx * alpha.width) / dstW)
                val aRaw = alpha.y[aRow + ax].toInt() and 0xFF
                // Remap limited-range alpha luma [16..235] gently so fully transparent [0..18] stays cleanly 0.
                val aVal = ((aRaw - 16) * 255 / 219).coerceIn(0, 255)
                if (aVal == 0) {
                    pixels[idx++] = 0
                    continue
                }
                val yVal = (color.y[yRow + sx].toInt() and 0xFF) - 16
                val uvIdx = uvRow + minOf(color.uvWidth - 1, sx / 2)
                val uVal = (color.u[uvIdx].toInt() and 0xFF) - 128
                val vVal = (color.v[uvIdx].toInt() and 0xFF) - 128
                val c298 = 298 * maxOf(0, yVal)
                val r = ((c298 + 409 * vVal + 128) shr 8).coerceIn(0, 255)
                val g = ((c298 - 100 * uVal - 208 * vVal + 128) shr 8).coerceIn(0, 255)
                val b = ((c298 + 516 * uVal + 128) shr 8).coerceIn(0, 255)
                pixels[idx++] = (aVal shl 24) or (r shl 16) or (g shl 8) or b
            }
        }
        return Bitmap.createBitmap(pixels, dstW, dstH, Bitmap.Config.ARGB_8888)
    }
}

/**
 * Plays a transparent `.webm` video sticker via Android's native `AnimatedImageDrawable` (after one-time VP9+Alpha
 * transcoding to a disk-cached Animated WebP). Zero black background, focus-aware pause/resume, and no `MediaPlayer` limits.
 */
@Composable
internal fun TransparentWebmStickerOverlay(
    cacheKey: String,
    loadWebmFile: suspend () -> File?,
    modifier: Modifier = Modifier,
    maxSide: Int = 180,
    retryKey: Any? = null,
    fallback: @Composable () -> Unit = {},
) {
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
    if (reducedMotion) {
        fallback()
        return
    }
    val active = rememberAppAnimationsActive()
    val awebpFile by produceState<File?>(null, cacheKey, retryKey) {
        if (value != null) return@produceState
        val webm = loadWebmFile() ?: return@produceState
        value = WebmStickerRenderer.animatedWebpFor(context, cacheKey, webm, maxSide)
    }
    val file = awebpFile
    if (file == null) {
        fallback()
        return
    }
    val drawable by produceState<AnimatedImageDrawable?>(null, file.absolutePath) {
        value = withContext(Dispatchers.IO) {
            runCatching {
                ImageDecoder.decodeDrawable(ImageDecoder.createSource(file)) as? AnimatedImageDrawable
            }.getOrNull()
        }
    }
    val anim = drawable
    if (anim == null) {
        fallback()
        return
    }
    LaunchedEffect(anim, active) {
        if (active) anim.start() else anim.stop()
    }
    DisposableEffect(anim) {
        onDispose { anim.stop() }
    }
    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            ImageView(ctx).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                setImageDrawable(anim)
            }
        },
        update = { iv ->
            if (iv.drawable !== anim) iv.setImageDrawable(anim)
        },
    )
}
