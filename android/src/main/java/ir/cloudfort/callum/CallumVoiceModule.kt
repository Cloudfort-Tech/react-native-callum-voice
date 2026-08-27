// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Build
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * React Native native module for Android audio capture and playback.
 *
 * Handles microphone recording (AudioRecord) and audio playback (AudioTrack)
 * using PCM 16-bit mono at 48000 Hz. Communicates audio data to/from the
 * JavaScript layer via DeviceEventManagerModule events.
 */
class CallumVoiceModule(reactContext: ReactApplicationContext)
    : ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val MODULE_NAME = "CallumVoice"
        private const val SAMPLE_RATE = 48000
        private const val FRAME_SIZE = 960 // 20ms at 48kHz

        // JS event names
        private const val EVENT_AUDIO_CAPTURED = "onAudioCaptured"
        private const val EVENT_AUDIO_ERROR = "onAudioError"
    }

    private var audioRecord: AudioRecord? = null
    private var audioTrack: AudioTrack? = null
    private var captureThread: Thread? = null
    private var playbackThread: Thread? = null
    private var captureRunning = false
    private var playbackRunning = false

    override fun getName(): String = MODULE_NAME

    /**
     * Exported constants accessible from JavaScript via NativeModules.CallumVoice.
     */
    override fun getConstants(): Map<String, Any> {
        return hashMapOf(
            "SAMPLE_RATE" to SAMPLE_RATE,
            "FRAME_SIZE" to FRAME_SIZE
        )
    }

    // ── Microphone Capture ─────────────────────────────────────────

    @ReactMethod
    fun startAudioCapture(promise: Promise) {
        try {
            val bufferSize = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )

            if (bufferSize == AudioRecord.ERROR || bufferSize == AudioRecord.ERROR_BAD_VALUE) {
                promise.reject("AUDIO_ERROR", "Cannot get minimum buffer size")
                return
            }

            val audioSource = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                MediaRecorder.AudioSource.VOICE_COMMUNICATION
            } else {
                MediaRecorder.AudioSource.VOICE_COMMUNICATION
            }

            audioRecord = AudioRecord(
                audioSource,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufferSize * 2
            )

            if (audioRecord?.state != AudioRecord.STATE_INITIALIZED) {
                promise.reject("AUDIO_ERROR", "AudioRecord initialization failed")
                return
            }

            // Configure audio processing
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val audioSessionId = audioRecord!!.audioSessionId
                // TODO: Attach AcousticEchoCanceler, NoiseSuppressor, AutomaticGainController
            }

            audioRecord!!.startRecording()
            captureRunning = true

            captureThread = Thread {
                val buffer = ShortArray(FRAME_SIZE)
                while (captureRunning) {
                    val read = audioRecord?.read(buffer, 0, FRAME_SIZE) ?: -1
                    if (read > 0) {
                        // Send captured PCM samples to JavaScript
                        val writableArray = Arguments.createArray()
                        for (i in 0 until read) {
                            writableArray.pushInt(buffer[i].toInt())
                        }
                        reactApplicationContext
                            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                            .emit(EVENT_AUDIO_CAPTURED, writableArray)
                    }
                }
            }.apply {
                name = "CallumVoice-Capture"
                start()
            }

            promise.resolve(null)
        } catch (e: SecurityException) {
            promise.reject("PERMISSION_DENIED", "Microphone permission not granted", e)
        } catch (e: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to start audio capture: ${e.message}", e)
        }
    }

    @ReactMethod
    fun stopAudioCapture(promise: Promise) {
        captureRunning = false
        try {
            captureThread?.join(1000)
            audioRecord?.stop()
            audioRecord?.release()
        } catch (e: Exception) {
            // ignore cleanup errors
        }
        audioRecord = null
        captureThread = null
        promise.resolve(null)
    }

    // ── Audio Playback ─────────────────────────────────────────────

    @ReactMethod
    fun startAudioPlayback(promise: Promise) {
        try {
            val bufferSize = AudioTrack.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )

            if (bufferSize == AudioTrack.ERROR || bufferSize == AudioTrack.ERROR_BAD_VALUE) {
                promise.reject("AUDIO_ERROR", "Cannot get minimum buffer size")
                return
            }

            val streamType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                AudioManager.STREAM_VOICE_CALL
            } else {
                AudioManager.STREAM_VOICE_CALL
            }

            audioTrack = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                AudioTrack.Builder()
                    .setAudioAttributes(
                        android.media.AudioAttributes.Builder()
                            .setUsage(android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setSampleRate(SAMPLE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .build()
                    )
                    .setBufferSizeInBytes(bufferSize * 2)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
            } else {
                @Suppress("DEPRECATION")
                AudioTrack(
                    streamType,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize * 2,
                    AudioTrack.MODE_STREAM
                )
            }

            if (audioTrack?.state != AudioTrack.STATE_INITIALIZED) {
                promise.reject("AUDIO_ERROR", "AudioTrack initialization failed")
                return
            }

            audioTrack!!.play()
            playbackRunning = true

            // TODO: Implement playback loop that receives audio from JS and writes to AudioTrack
            // For now, audio playback is handled via enqueuePeerAudio method

            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to start audio playback: ${e.message}", e)
        }
    }

    @ReactMethod
    fun stopAudioPlayback(promise: Promise) {
        playbackRunning = false
        try {
            playbackThread?.join(1000)
            audioTrack?.stop()
            audioTrack?.release()
        } catch (e: Exception) {
            // ignore cleanup errors
        }
        audioTrack = null
        playbackThread = null
        promise.resolve(null)
    }

    /**
     * Enqueue PCM audio samples for a specific peer.
     * Called from JavaScript when binary audio is received from the server.
     */
    @ReactMethod
    fun enqueuePeerAudio(peerId: String, samples: ReadableArray) {
        if (audioTrack == null || !playbackRunning) return

        val shortArray = ShortArray(samples.size())
        for (i in 0 until samples.size()) {
            shortArray[i] = samples.getInt(i).toShort()
        }

        audioTrack?.write(shortArray, 0, shortArray.size)
    }

    // ── Speaker Routing ────────────────────────────────────────────

    @ReactMethod
    fun setSpeakerphoneOn(on: Boolean, promise: Promise) {
        try {
            val audioManager = reactApplicationContext
                .getSystemService(ReactApplicationContext.AUDIO_SERVICE) as AudioManager

            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            audioManager.isSpeakerphoneOn = on

            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to set speakerphone: ${e.message}", e)
        }
    }

    // ── Audio Session ──────────────────────────────────────────────

    @ReactMethod
    fun configureAudioSession(promise: Promise) {
        try {
            val audioManager = reactApplicationContext
                .getSystemService(ReactApplicationContext.AUDIO_SERVICE) as AudioManager

            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            audioManager.isMusicActive = false

            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to configure audio session: ${e.message}", e)
        }
    }

    override fun onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy()
        captureRunning = false
        playbackRunning = false
        try {
            audioRecord?.stop()
            audioRecord?.release()
        } catch (e: Exception) { }
        try {
            audioTrack?.stop()
            audioTrack?.release()
        } catch (e: Exception) { }
        audioRecord = null
        audioTrack = null
    }
}
