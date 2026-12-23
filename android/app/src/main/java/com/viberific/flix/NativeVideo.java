package com.viberific.flix;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioCapabilities;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * The TV's own player, under the web app's controls (see public/nativevideo.js for the page's half).
 *
 * A WebView has no AC-3 / E-AC-3 decoder, so every 5.1 WEB-DL used to be served as a playlist with its sound converted to
 * stereo on the box -- slow to start from a cold drive, and the surround thrown away. ExoPlayer hands the untouched Dolby
 * track to the television (passthrough), or decodes it with the device's own Dolby decoder, so the box sends the file as
 * it is and does no work at all.
 *
 * The picture is drawn on a SurfaceView BEHIND the WebView; the page makes itself transparent over it while it plays, so
 * the controls, the wait screen and the subtitles are exactly the web app's. Calls arrive from the page on a binder thread
 * and are posted to the main thread, which is the only one ExoPlayer may be touched from. The player's state goes back to
 * the page as a small JSON snapshot on every change and twice a second while something is loaded.
 *
 * Only on a television: caps() reports nothing anywhere else, so a phone's page never asks the box for a native play.
 *
 * Every call from the page is followed only while the page is the server's own (PageTrust), and only until the activity
 * is destroyed: a call still queued then is dropped, or it would open a player and a timer nothing ever released. The
 * calls arrive through PageBridge (calls, below), which gives the bridge to the server's main frame alone; the
 * @JavascriptInterface methods are the same calls for a WebView that cannot do that.
 */
final class NativeVideo {
    private final Activity act;
    private final FrameLayout root;
    private final View stage;
    private final WebView web;
    private final int bg;
    private final boolean tv;
    private final PageTrust trust;
    private final Handler main = new Handler(Looper.getMainLooper());

    private ExoPlayer player;
    private FrameLayout holder;
    private SurfaceView surface;
    private int videoW, videoH;
    private int seekAsked, seekArrived, seekDone;
    private String error;
    /** The app is out of sight (Activity.onStop to onStart): nothing may start playing until it is back. */
    private boolean hidden;
    /** The player was stopped (its stream and decoder let go) after the app had been out of sight for a while. */
    private boolean idled;
    /** The activity is gone: nothing may be opened again. */
    private boolean destroyed;

    /** How long a paused episode keeps its stream to the box open while the app is out of sight. */
    private static final long IDLE_AFTER_MS = 30_000;

    NativeVideo(Activity act, FrameLayout root, View stage, WebView web, int bg, boolean tv, PageTrust trust) {
        this.act = act; this.root = root; this.stage = stage; this.web = web; this.bg = bg; this.tv = tv; this.trust = trust;
    }

    /** The page's snapshot twice a second, only while the app is on screen: a hidden page has nobody to show it to. */
    private final Runnable pump = new Runnable() {
        @Override public void run() {
            if (player == null || hidden || destroyed) return;
            send();
            main.postDelayed(this, 500);
        }
    };

    /**
     * Out of sight for a while: the paused player lets go of its stream to the box and its decoder (ExoPlayer.stop keeps
     * the episode and the position), so it is not left buffering over an open connection for as long as the TV stays on
     * something else. Back in the app it is prepared again where it was.
     */
    private final Runnable idle = () -> {
        if (player == null || !hidden || destroyed) return;
        player.stop();
        idled = true;
    };

    /** A call from the page, run on the main thread, and only while the page is the server's and the activity lives. */
    private void fromPage(Runnable r) {
        main.post(() -> {
            if (destroyed || !trust.owns(web.getUrl())) return;
            r.run();
        });
    }

    // ---- what the page calls --------------------------------------------------------------------------------------------

    /** The page's calls as PageBridge messages: the same methods as below. caps is worked out off the main thread. */
    final PageBridge.Calls calls = (m, a, answer) -> {
        switch (m) {
            case "caps": {
                Thread t = new Thread(() -> answer.send(caps()), "FlixCaps");
                t.setDaemon(true);
                t.start();
                break;
            }
            case "load": load(a.optString(0, ""), a.optDouble(1, 0), a.optBoolean(2, false)); break;
            case "play": play(); break;
            case "pause": pause(); break;
            case "seek": seek(a.optDouble(0, 0), a.optInt(1, 0)); break;
            case "stop": stop(); break;
            default: break;
        }
    };

    /** The sound codecs this device plays as they are: passed through to the television, or a Dolby decoder of its own. */
    @JavascriptInterface
    public String caps() {
        JSONArray audio = new JSONArray();
        if (tv) {
            AudioCapabilities ac = null;
            try { ac = audioCapabilities(); } catch (Throwable ignored) { /* none known */ }
            if (takes(ac, C.ENCODING_AC3, MimeTypes.AUDIO_AC3)) audio.put("ac3");
            if (takes(ac, C.ENCODING_E_AC3, MimeTypes.AUDIO_E_AC3)) audio.put("eac3");
        }
        try { return new JSONObject().put("audio", audio).toString(); } catch (Exception e) { return "{\"audio\":[]}"; }
    }

    @SuppressWarnings("deprecation")
    private AudioCapabilities audioCapabilities() { return AudioCapabilities.getCapabilities(act); }

    private static boolean takes(AudioCapabilities ac, int encoding, String mime) {
        if (ac != null && ac.supportsEncoding(encoding)) return true;
        try { return !MediaCodecUtil.getDecoderInfos(mime, false, false).isEmpty(); } catch (Throwable e) { return false; }
    }

    @JavascriptInterface public void load(String url, double startSec, boolean play) { fromPage(() -> doLoad(url, startSec, play)); }
    /** Not while the app is out of sight: the page keeps running there, and its retries and reopenings asked to play. */
    @JavascriptInterface public void play() { fromPage(() -> { if (player != null) { if (!hidden) player.play(); send(); } }); }
    @JavascriptInterface public void pause() { fromPage(() -> { if (player != null) { player.pause(); send(); } }); }
    @JavascriptInterface public void seek(double sec, int id) {
        fromPage(() -> {
            if (player == null) return;
            seekAsked = id;
            player.seekTo(Math.max(0, Math.round(sec * 1000)));
            send();
        });
    }
    /** Stopping is always followed, whatever page asks: it only ever lets go of the player. */
    @JavascriptInterface public void stop() { main.post(() -> { if (!destroyed) release(); }); }

    // ---- the activity ---------------------------------------------------------------------------------------------------

    /*
     * Nothing happens on onPause. An overlay over the app -- the Assistant listening, the quick settings panel -- pauses the
     * activity without hiding it, and pausing there left the episode paused for good once the overlay closed, since
     * onResume never played it again. The Assistant takes the sound while it listens, and the player gives way to that
     * by itself and carries on after (audio focus, see doLoad); everything that really hides the app comes to onStop.
     */

    /**
     * The app is out of sight: Home, another app, Back out of Flix, the screen off. The player is paused and stays paused
     * until the app is back -- a play() or a reopening the page asks for meanwhile is not followed -- so an episode is
     * never heard from an app nobody can see. Back in the app the viewer presses play.
     */
    void onStop() {
        hidden = true;
        main.removeCallbacks(pump);
        if (player != null) {
            player.pause();
            send();
            main.removeCallbacks(idle);
            main.postDelayed(idle, IDLE_AFTER_MS);
        }
    }

    void onStart() {
        hidden = false;
        main.removeCallbacks(idle);
        if (player == null) return;
        if (idled) { idled = false; player.prepare(); }
        main.removeCallbacks(pump);
        main.post(pump);
    }

    /** The activity is being destroyed: let go of everything, and drop whatever the page still had queued. */
    void destroy() {
        destroyed = true;
        release();
        main.removeCallbacksAndMessages(null);
    }

    void release() {
        main.removeCallbacks(pump);
        main.removeCallbacks(idle);
        idled = false;
        if (player != null) { player.release(); player = null; }
        if (holder != null) { root.removeView(holder); holder = null; surface = null; }
        videoW = videoH = 0; error = null; seekAsked = seekArrived = seekDone = 0;
        // The page is opaque again: the WebView and its frame go back to the app's own background.
        web.setBackgroundColor(bg);
        stage.setBackgroundColor(bg);
    }

    // ---- inside ---------------------------------------------------------------------------------------------------------

    private void doLoad(String url, double startSec, boolean play) {
        release();
        // Only the server this app is pointed at: the bridge is open to the page, and the page is that server's.
        // (fromPage has already made sure the page is the server's.)
        Uri page = Uri.parse(String.valueOf(web.getUrl()));
        Uri media = Uri.parse(url);
        if (page.getHost() == null || !page.getHost().equalsIgnoreCase(media.getHost())) {
            error = "refused a link to another host";
            send();
            return;
        }
        holder = new FrameLayout(act);
        holder.setBackgroundColor(Color.BLACK);
        surface = new SurfaceView(act);
        holder.addView(surface, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));
        root.addView(holder, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        holder.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> { if (r - l != or - ol || b - t != ob - ot) fit(); });
        web.setBackgroundColor(Color.TRANSPARENT);
        stage.setBackgroundColor(Color.TRANSPARENT);

        Map<String, String> headers = new HashMap<>();
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) headers.put("Cookie", cookie);
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
            .setUserAgent("FlixApp")
            .setConnectTimeoutMs(30_000)
            .setReadTimeoutMs(60_000)
            .setDefaultRequestProperties(headers);
        // A film's sound, with audio focus: music playing on the TV stops when an episode starts instead of playing over
        // it, and the episode pauses for a call or another player and ducks or pauses while the Assistant listens,
        // carrying on after. The page follows those pauses (nativevideo.js takes a pause the player made itself).
        // Unplugged headphones or speakers pause it rather than blaring from the TV.
        AudioAttributes sound = new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build();
        player = new ExoPlayer.Builder(act)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(http))
            .setAudioAttributes(sound, true)
            .setHandleAudioBecomingNoisy(true)
            .build();
        player.setVideoSurfaceView(surface);
        player.addListener(new Player.Listener() {
            @Override public void onEvents(Player p, Player.Events events) { send(); }
            @Override public void onPlayerError(PlaybackException e) {
                error = e.getErrorCodeName() + ": " + e.getMessage();
                send();
            }
            @Override public void onVideoSizeChanged(VideoSize size) {
                videoW = Math.round(size.width * (size.pixelWidthHeightRatio > 0 ? size.pixelWidthHeightRatio : 1f));
                videoH = size.height;
                fit();
            }
            @Override public void onPositionDiscontinuity(Player.PositionInfo o, Player.PositionInfo n, int reason) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) seekArrived = seekAsked;
            }
        });
        player.setMediaItem(MediaItem.fromUri(media), Math.max(0, Math.round(startSec * 1000)));
        player.setPlayWhenReady(play && !hidden);
        player.prepare();
        if (hidden) main.postDelayed(idle, IDLE_AFTER_MS);
        else main.post(pump);
    }

    /** The picture as large as fits, its own shape kept, centred: what object-fit: contain did for the page's <video>. */
    private void fit() {
        if (holder == null || surface == null || videoW <= 0 || videoH <= 0) return;
        int w = holder.getWidth(), h = holder.getHeight();
        if (w <= 0 || h <= 0) return;
        int fw = w, fh = Math.round((float) w * videoH / videoW);
        if (fh > h) { fh = h; fw = Math.round((float) h * videoW / videoH); }
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(fw, fh, Gravity.CENTER);
        surface.setLayoutParams(lp);
    }

    private void send() {
        if (web == null || destroyed) return;
        try {
            JSONObject o = new JSONObject();
            if (player != null) {
                int st = player.getPlaybackState();
                if (st == Player.STATE_READY) seekDone = seekArrived;
                long dur = player.getDuration();
                o.put("pos", player.getCurrentPosition() / 1000.0)
                    .put("dur", dur == C.TIME_UNSET ? 0 : dur / 1000.0)
                    .put("buf", player.getBufferedPosition() / 1000.0)
                    .put("st", st)
                    .put("playing", player.isPlaying())
                    .put("pwr", player.getPlayWhenReady())
                    .put("w", videoW).put("h", videoH)
                    .put("seekDone", seekDone);
            }
            if (error != null) o.put("err", error);
            web.evaluateJavascript("window.__flixNative&&window.__flixNative(" + o + ")", null);
        } catch (Exception ignored) { /* a snapshot that could not be made is skipped; the next one follows */ }
    }
}
