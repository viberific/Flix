package com.viberific.flix;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Intent;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

/**
 * Flix as the system sees a media app: one media session for as long as the app runs, so Google Assistant on a Google TV
 * ("pause", "resume", "skip forward 30 seconds", "next episode", "stop"), the remote's media keys when the page has not
 * taken them, and the system's own media controls all reach the episode that is playing. Each request is handed to the
 * page (window.__flixMedia in player.js), which does exactly what the same press on the remote does there.
 *
 * The other way, the page tells the session what is on (window.FlixMedia.state, through PageBridge, about once a second
 * when something changes): playing, paused or loading, where it is and how long it is, and the show and episode -- the Assistant needs
 * the position to work out "skip forward 30 seconds", and the title to answer "what's playing?".
 *
 * Voice requests that name a show ("Play Severance on Flix", "Search for The Bear on Flix") come in as an intent to
 * MainActivity or as the session's play-from-search, and go to window.__flixVoice in app.js. One that arrives while the
 * app is still starting waits here until the page says it is ready (FlixMedia.ready).
 *
 * The session is active only while the app is on screen. Out of sight, the remote's Play button and "Hey Google,
 * resume" used to reach a page nobody could see and start the episode there, sound and no picture; now they go to
 * whatever else is playing, and a voice request that names a show arrives as an intent, which brings Flix to the front.
 *
 * What the page reports also decides two things outside the session: the screen is kept on only while an episode plays
 * (or is starting), so a TV left on Flix's home screen still reaches its screensaver and standby; and a self-update is
 * not installed while an episode is open (Updater.watching), since installing closes the app.
 */
final class FlixMedia {
    private static final long ALWAYS = PlaybackState.ACTION_PLAY_FROM_SEARCH | PlaybackState.ACTION_PREPARE_FROM_SEARCH;
    private static final long PLAYING = ALWAYS | PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_STOP
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS;

    private final Activity activity;
    private final WebView web;
    private final PageTrust trust;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final MediaSession session;
    private String pendingKind, pendingQuery;
    private boolean visible = true, released;

    @SuppressWarnings("deprecation")
    FlixMedia(Activity activity, WebView web, PageTrust trust) {
        this.activity = activity;
        this.web = web;
        this.trust = trust;
        session = new MediaSession(activity, "Flix");
        // Required before Android 8 for the session to be sent media buttons and transport controls; set by default after.
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        Intent open = new Intent(activity, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        session.setSessionActivity(PendingIntent.getActivity(activity, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { command("play", 0); }
            @Override public void onPause() { command("pause", 0); }
            @Override public void onStop() { command("stop", 0); }
            @Override public void onSeekTo(long ms) { command("seek", ms / 1000.0); }
            @Override public void onFastForward() { command("ff", 0); }
            @Override public void onRewind() { command("rw", 0); }
            @Override public void onSkipToNext() { command("next", 0); }
            @Override public void onSkipToPrevious() { command("prev", 0); }
            @Override public void onPlayFromSearch(String query, Bundle extras) { voice("play", query); }
            @Override public void onPrepareFromSearch(String query, Bundle extras) { voice("play", query); }
        });
        idle();
        session.setActive(true);
    }

    /**
     * A transport request, for the page's player. Nothing happens when no episode is open (the page answers false). Out
     * of sight only pause and stop are passed on: anything else would start or move an episode nobody can see.
     */
    private void command(String cmd, double arg) {
        main.post(() -> {
            if (released) return;
            if (!visible && !"pause".equals(cmd) && !"stop".equals(cmd)) return;
            web.evaluateJavascript("window.__flixMedia&&window.__flixMedia('" + cmd + "'," + arg + ")", null);
        });
    }

    /** The page is being replaced (a reload, another address): no episode is open any more. */
    void pageChanged() { if (!released) idle(); }

    /** The activity came to the front (onStart) or went out of sight (onStop). */
    void setVisible(boolean on) {
        if (released || visible == on) return;
        visible = on;
        session.setActive(on);
    }

    /** A request that names something to play ("play") or to look for ("search"); null or empty means "play something".
        Given to the page if it is ready for it (its app.js has loaded); otherwise kept until the page says it is. */
    void voice(String kind, String query) {
        main.post(() -> {
            if (released) return;
            String js = "(function(){if(!window.__flixVoice)return false;window.__flixVoice('" + kind + "',"
                    + JSONObject.quote(query == null ? "" : query) + ");return true})()";
            web.evaluateJavascript(js, done -> { if (!"true".equals(done)) { pendingKind = kind; pendingQuery = query; } });
        });
    }

    /** The page's calls as PageBridge messages (see there): the same methods as the @JavascriptInterface ones below. */
    final PageBridge.Calls calls = (m, a, answer) -> {
        switch (m) {
            case "ready": ready(); break;
            case "state": state(a.optString(0, "")); break;
            case "end": end(); break;
            default: break;
        }
    };

    /** A call from the page, run on the main thread, and only while the page is the server's own. */
    private void fromPage(Runnable r) {
        main.post(() -> {
            if (released || !trust.owns(web.getUrl())) return;
            r.run();
        });
    }

    @JavascriptInterface
    public void ready() {
        fromPage(() -> {
            if (pendingKind != null) { String k = pendingKind, q = pendingQuery; pendingKind = pendingQuery = null; voice(k, q); }
        });
    }

    @JavascriptInterface
    public void state(String json) {
        fromPage(() -> {
            try {
                JSONObject o = new JSONObject(json);
                String st = o.optString("state");
                Updater.watching = true;
                // Playing, or about to: the viewer is waiting for the picture. Paused, the TV may go to its screensaver.
                keepScreenOn(!"paused".equals(st));
                int state = "playing".equals(st) ? PlaybackState.STATE_PLAYING : "paused".equals(st) ? PlaybackState.STATE_PAUSED
                        : PlaybackState.STATE_BUFFERING;
                long actions = PLAYING | (o.optBoolean("next") ? PlaybackState.ACTION_SKIP_TO_NEXT : 0);
                session.setPlaybackState(new PlaybackState.Builder()
                        .setActions(actions)
                        .setState(state, o.optLong("pos"), state == PlaybackState.STATE_PLAYING ? 1f : 0f, SystemClock.elapsedRealtime())
                        .build());
                String title = o.optString("title"), sub = o.optString("subtitle");
                session.setMetadata(new MediaMetadata.Builder()
                        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                        .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, title)
                        .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, sub)
                        .putString(MediaMetadata.METADATA_KEY_ARTIST, sub)
                        .putLong(MediaMetadata.METADATA_KEY_DURATION, o.optLong("dur"))
                        .build());
            } catch (Exception e) { /* a malformed report is skipped; the next one is a second away */ }
        });
    }

    /** The episode was closed: nothing is playing, but a voice request can still start something. */
    @JavascriptInterface
    public void end() { fromPage(this::idle); }

    private void keepScreenOn(boolean on) {
        if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private void idle() {
        Updater.watching = false;
        keepScreenOn(false);
        session.setPlaybackState(new PlaybackState.Builder().setActions(ALWAYS)
                .setState(PlaybackState.STATE_NONE, 0, 0f, SystemClock.elapsedRealtime()).build());
        session.setMetadata(null);
    }

    void release() {
        released = true;
        Updater.watching = false;
        main.removeCallbacksAndMessages(null);
        session.setActive(false);
        session.release();
    }
}
