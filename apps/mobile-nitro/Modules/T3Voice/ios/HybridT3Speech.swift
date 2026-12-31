internal import AVFoundation
internal import Foundation
internal import NitroModules

/// apps/mobile's expo-speech on iOS: AVSpeechSynthesizer, which queues each utterance after the
/// ones before it. It never changes the audio session, so a dictation session is left as it is.
final class HybridT3Speech: HybridT3SpeechSpec {
  private lazy var engine = SpeechEngine()

  func isAvailable() throws -> any Promise<Bool> {
    return .async { true }
  }

  func availableVoices() throws -> any Promise<[SpeechVoice]> {
    return .async {
      AVSpeechSynthesisVoice.speechVoices().map { voice in
        SpeechVoice(
          identifier: voice.identifier,
          name: voice.name,
          language: voice.language,
          quality: voice.quality == .default ? "default" : "enhanced"
        )
      }
    }
  }

  func setOnEvent(listener: (any Callback<(SpeechEvent), Void>)?) throws {
    engine.onEvent = listener
  }

  func speak(text: String, options: SpeechOptions) throws -> String {
    return engine.speak(text, options: options)
  }

  func pause() throws -> Bool { engine.synthesizer.pauseSpeaking(at: .word) }

  func resume() throws -> Bool { engine.synthesizer.continueSpeaking() }

  func stop() throws { engine.stop() }

  func isSpeaking() throws -> Bool { engine.synthesizer.isSpeaking }

  func dispose() {
    engine.stop()
  }
}

/// Owns the synthesizer and names each queued utterance, since its delegate reports utterances.
/// JavaScript queues and stops on its thread while the delegate reports on main; the lock guards
/// the names, as T3Platform's delegates do.
private final class SpeechEngine: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
  let synthesizer = AVSpeechSynthesizer()
  var onEvent: (any Callback<(SpeechEvent), Void>)?
  /// Utterance ids by utterance; written on the JS thread, read on the delegate's.
  private var ids: [ObjectIdentifier: String] = [:]
  private let lock = NSLock()

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  func speak(_ text: String, options: SpeechOptions) -> String {
    let id = UUID().uuidString
    let utterance = AVSpeechUtterance(string: text)
    // As expo-speech: a known voice wins, else the language's default voice.
    if let identifier = options.voice, let voice = AVSpeechSynthesisVoice(identifier: identifier) {
      utterance.voice = voice
    } else if let language = options.language {
      utterance.voice = AVSpeechSynthesisVoice(language: language)
    }
    utterance.rate = min(
      max(AVSpeechUtteranceDefaultSpeechRate * Float(options.rate), AVSpeechUtteranceMinimumSpeechRate),
      AVSpeechUtteranceMaximumSpeechRate
    )
    if let pitch = options.pitch { utterance.pitchMultiplier = min(max(Float(pitch), 0.5), 2) }
    lock.lock()
    ids[ObjectIdentifier(utterance)] = id
    lock.unlock()
    synthesizer.speak(utterance)
    return id
  }

  /// Ends the utterance speaking and drops the queue. Every utterance still owed an ending reports
  /// `stopped` here, since a dropped utterance that never started may get no delegate call.
  func stop() {
    lock.lock()
    let pending = ids
    ids.removeAll()
    lock.unlock()
    synthesizer.stopSpeaking(at: .immediate)
    for id in pending.values {
      onEvent?.callAndForget(
        SpeechEvent(utteranceId: id, type: "stopped", charIndex: 0, charLength: 0, message: "")
      )
    }
  }

  private func emit(
    _ type: String, _ utterance: AVSpeechUtterance, range: NSRange? = nil, finished: Bool = false
  ) {
    lock.lock()
    let id = finished ? ids.removeValue(forKey: ObjectIdentifier(utterance)) : ids[ObjectIdentifier(utterance)]
    lock.unlock()
    guard let id else { return }
    onEvent?.callAndForget(
      SpeechEvent(
        utteranceId: id,
        type: type,
        charIndex: Double(range?.location ?? 0),
        charLength: Double(range?.length ?? 0),
        message: ""
      )
    )
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
    emit("start", utterance)
  }

  func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer,
    willSpeakRangeOfSpeechString characterRange: NSRange,
    utterance: AVSpeechUtterance
  ) {
    emit("word", utterance, range: characterRange)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    emit("done", utterance, finished: true)
  }

  // Only reports an utterance `stop` has not already reported.
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    emit("stopped", utterance, finished: true)
  }
}
