package com.margelo.nitro.app.t3voice

import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred

/**
 * apps/mobile's expo-speech on Android: TextToSpeech, queuing each utterance with QUEUE_ADD. It
 * cannot pause, and it never changes audio focus beyond what the engine itself requests.
 */
class HybridT3Speech : HybridT3SpeechSpec() {
  private val ready = CompletableDeferred<Boolean>()

  @Volatile private var listener: Callback<(event: SpeechEvent) -> Unit>? = null

  /** Utterances queued or speaking that have not yet reported how they ended. */
  private val pending = ConcurrentHashMap.newKeySet<String>()

  private val engine: TextToSpeech =
    TextToSpeech(AndroidHost.context.applicationContext) { status ->
      ready.complete(status == TextToSpeech.SUCCESS)
    }.apply {
      setOnUtteranceProgressListener(
        object : UtteranceProgressListener() {
          override fun onStart(utteranceId: String) = emit("start", utteranceId)

          override fun onRangeStart(utteranceId: String, start: Int, end: Int, frame: Int) =
            emit("word", utteranceId, start, end - start)

          override fun onDone(utteranceId: String) = finish("done", utteranceId)

          override fun onStop(utteranceId: String, interrupted: Boolean) =
            finish("stopped", utteranceId)

          @Deprecated("Deprecated in Java")
          override fun onError(utteranceId: String) =
            finish("error", utteranceId, "The speech engine failed.")

          override fun onError(utteranceId: String, errorCode: Int) =
            finish("error", utteranceId, "The speech engine failed ($errorCode).")
        },
      )
    }

  private fun emit(
    type: String,
    utteranceId: String,
    charIndex: Int = 0,
    charLength: Int = 0,
    message: String = "",
  ) {
    if (utteranceId !in pending) return
    listener?.callAndForget(
      SpeechEvent(utteranceId, type, charIndex.toDouble(), charLength.toDouble(), message),
    )
  }

  /** Reports how an utterance ended, once; later reports for it are dropped. */
  private fun finish(type: String, utteranceId: String, message: String = "") {
    if (!pending.remove(utteranceId)) return
    listener?.callAndForget(SpeechEvent(utteranceId, type, 0.0, 0.0, message))
  }

  override fun isAvailable(): Promise<Boolean> = Promise.async { ready.await() }

  override fun availableVoices(): Promise<Array<SpeechVoice>> =
    Promise.async {
      if (!ready.await()) return@async emptyArray()
      // As expo-speech: the voice name is its identifier, and better than normal is enhanced.
      engine.voices.orEmpty().map { voice ->
        SpeechVoice(
          identifier = voice.name,
          name = voice.name,
          language = voice.locale.toLanguageTag(),
          quality = if (voice.quality > Voice.QUALITY_NORMAL) "enhanced" else "default",
        )
      }.toTypedArray()
    }

  override fun setOnEvent(listener: Callback<(event: SpeechEvent) -> Unit>?) {
    this.listener = listener
  }

  override fun speak(text: String, options: SpeechOptions): String {
    val id = UUID.randomUUID().toString()
    pending.add(id)
    val refusal =
      when {
        !ready.isCompleted || !ready.getCompleted() -> "The speech engine is not ready."
        text.length > TextToSpeech.getMaxSpeechInputLength() -> "The text is too long to speak at once."
        else -> null
      }
    if (refusal != null) {
      finish("error", id, refusal)
      return id
    }
    // As expo-speech: a known voice, else the language's default voice. Voice and language belong
    // to the whole engine, so an utterance without either goes back to the default voice.
    val voice = options.voice?.let { name -> engine.voices?.firstOrNull { it.name == name } }
    val language = options.language?.let { Locale.forLanguageTag(it) }
    when {
      voice != null -> engine.voice = voice
      language != null -> engine.language = language
      else -> engine.defaultVoice?.let { engine.voice = it }
    }
    engine.setSpeechRate(options.rate.toFloat())
    engine.setPitch(options.pitch?.toFloat() ?: 1f)
    if (engine.speak(text, TextToSpeech.QUEUE_ADD, Bundle(), id) != TextToSpeech.SUCCESS) {
      finish("error", id, "The speech engine refused the text.")
    }
    return id
  }

  override fun pause(): Boolean = false

  override fun resume(): Boolean = false

  override fun stop() {
    val dropped = pending.toList()
    pending.clear()
    engine.stop()
    for (id in dropped) listener?.callAndForget(SpeechEvent(id, "stopped", 0.0, 0.0, ""))
  }

  override fun isSpeaking(): Boolean = engine.isSpeaking

  override fun dispose() {
    stop()
    engine.shutdown()
    super.dispose()
  }

  companion object : HybridT3SpeechSpec.Companion {
    override fun constructor(): HybridT3Speech = HybridT3Speech()
  }
}
