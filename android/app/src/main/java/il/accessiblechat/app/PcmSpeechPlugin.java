package il.accessiblechat.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Speech recognition fed with PCM audio from the web page (Android 13+), so the
 * microphone stays with the WebRTC call and both work at the same time.
 */
@CapacitorPlugin(name = "PcmSpeech")
public class PcmSpeechPlugin extends Plugin {

    private SpeechRecognizer recognizer;
    private OutputStream out;
    private ParcelFileDescriptor readFd;
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void available(PluginCall call) {
        JSObject r = new JSObject();
        r.put("available", Build.VERSION.SDK_INT >= 33 && SpeechRecognizer.isRecognitionAvailable(getContext()));
        r.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(r);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33) {
            call.reject("Android 13 or newer is needed");
            return;
        }
        final String lang = call.getString("language", "he-IL");
        final int rate = call.getInt("sampleRate", 16000);
        main.post(() -> {
            try {
                stopInternal();
                ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
                readFd = pipe[0];
                out = new ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]);
                recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                recognizer.setRecognitionListener(new Listener());
                Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
                i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
                i.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, readFd);
                i.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
                i.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
                i.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, rate);
                i.putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE);
                recognizer.startListening(i);
                call.resolve();
            } catch (Exception e) {
                call.reject(String.valueOf(e.getMessage()));
            }
        });
    }

    /** Route call audio to the loudspeaker (or earpiece) and optionally set call volume to maximum. */
    @PluginMethod
    public void audioRoute(PluginCall call) {
        final boolean speaker = Boolean.TRUE.equals(call.getBoolean("speaker", true));
        final boolean max = Boolean.TRUE.equals(call.getBoolean("maxVolume", false));
        main.post(() -> {
            try {
                AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
                am.setMode(AudioManager.MODE_IN_COMMUNICATION);
                boolean routed = false;
                if (Build.VERSION.SDK_INT >= 31) {
                    if (speaker) {
                        for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) {
                            if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                                routed = am.setCommunicationDevice(d);
                                break;
                            }
                        }
                    } else {
                        am.clearCommunicationDevice();
                        routed = true;
                    }
                }
                if (!routed) am.setSpeakerphoneOn(speaker);
                if (max) {
                    am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL), 0);
                }
                getActivity().setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);
                JSObject r = new JSObject();
                r.put("volume", am.getStreamVolume(AudioManager.STREAM_VOICE_CALL));
                r.put("max", am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL));
                call.resolve(r);
            } catch (Exception e) {
                call.reject(String.valueOf(e.getMessage()));
            }
        });
    }

    @PluginMethod
    public void audioReset(PluginCall call) {
        main.post(() -> {
            try {
                AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
                if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice();
                am.setSpeakerphoneOn(false);
                am.setMode(AudioManager.MODE_NORMAL);
                getActivity().setVolumeControlStream(AudioManager.USE_DEFAULT_STREAM_TYPE);
            } catch (Exception ignored) {}
            call.resolve();
        });
    }

    @PluginMethod
    public void push(PluginCall call) {
        final String b64 = call.getString("data");
        final OutputStream o = out;
        if (o != null && b64 != null) {
            final byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            writer.execute(() -> {
                try {
                    o.write(bytes);
                } catch (IOException ignored) {}
            });
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        main.post(() -> {
            closeOut();
            call.resolve();
        });
    }

    private void closeOut() {
        final OutputStream o = out;
        out = null;
        if (o != null) {
            writer.execute(() -> {
                try {
                    o.close();
                } catch (IOException ignored) {}
            });
        }
    }

    private void stopInternal() {
        closeOut();
        if (recognizer != null) {
            try {
                recognizer.cancel();
                recognizer.destroy();
            } catch (Exception ignored) {}
            recognizer = null;
        }
        if (readFd != null) {
            try {
                readFd.close();
            } catch (IOException ignored) {}
            readFd = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        main.post(this::stopInternal);
    }

    private void sendText(String event, Bundle b) {
        ArrayList<String> m = b == null ? null : b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        JSObject r = new JSObject();
        r.put("text", m != null && !m.isEmpty() ? m.get(0) : "");
        notifyListeners(event, r);
    }

    private void sendState(String s) {
        JSObject r = new JSObject();
        r.put("state", s);
        notifyListeners("state", r);
    }

    private class Listener implements RecognitionListener {
        @Override public void onReadyForSpeech(Bundle params) { sendState("ready"); }
        @Override public void onBeginningOfSpeech() { sendState("speech"); }
        @Override public void onRmsChanged(float rmsdB) {}
        @Override public void onBufferReceived(byte[] buffer) {}
        @Override public void onEndOfSpeech() { sendState("endspeech"); }
        @Override public void onError(int error) {
            JSObject r = new JSObject();
            r.put("code", error);
            notifyListeners("error", r);
        }
        @Override public void onResults(Bundle results) { sendText("final", results); }
        @Override public void onPartialResults(Bundle partialResults) { sendText("partial", partialResults); }
        @Override public void onSegmentResults(Bundle segmentResults) { sendText("segment", segmentResults); }
        @Override public void onEndOfSegmentedSession() { sendState("end"); }
        @Override public void onEvent(int eventType, Bundle params) {}
    }
}
