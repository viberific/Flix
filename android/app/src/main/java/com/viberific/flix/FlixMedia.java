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
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

/**
 * Flix as the system sees a media app: one media session for as long as the app runs, so Google Assistant on a Google TV
 * ("pause", "resume", "skip forward 30 seconds", "next episode", "stop"), the remote's media keys when the page has not
 * taken them, and the system's own media controls all reach the episode that is playing. Each request is handed to the
 * page (window.__flixMedia in player.js), which does exactly what the same press on the remote does there.
 *
 * The other way, the page tells the session what is on (window.FlixMedia.state, about once a second when something
 * changes): playing, paused or loading, where it is and how long it is, and the show and episode -- the Assistant needs
 * the position to work out "skip forward 30 seconds", and the title to answer "what's playing?".
 *
 * Voice requests that name a show ("Play Severance on Flix", "Search for The Bear on Flix") come in as an intent to
 * MainActivity or as the session's play-from-search, and go to window.__flixVoice in app.js. One that arrives while the
 * app is still starting waits here until the page says it is ready (FlixMedia.ready).
 */
final class FlixMedia {
    private static final long ALWAYS = PlaybackState.ACTION_PLAY_FROM_SEARCH | PlaybackState.ACTION_PREPARE_FROM_SEARCH;
    private static final long PLAYING = ALWAYS | PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_STOP
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS;

    private final WebView web;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final MediaSession session;
    private String pendingKind, pendingQuery;

    @SuppressWarnings("deprecation")
    FlixMedia(Activity activity, WebView web) {
        this.web = web;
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

    /** A transport request, for the page's player. Nothing happens when no episode is open (the page answers false). */
    private void command(String cmd, double arg) {
        main.post(() -> web.evaluateJavascript("window.__flixMedia&&window.__flixMedia('" + cmd + "'," + arg + ")", null));
    }

    /** A request that names something to play ("play") or to look for ("search"); null or empty means "play something".
        Given to the page if it is ready for it (its app.js has loaded); otherwise kept until the page says it is. */
    void voice(String kind, String query) {
        main.post(() -> {
            String js = "(function(){if(!window.__flixVoice)return false;window.__flixVoice('" + kind + "',"
                    + JSONObject.quote(query == null ? "" : query) + ");return true})()";
            web.evaluateJavascript(js, done -> { if (!"true".equals(done)) { pendingKind = kind; pendingQuery = query; } });
        });
    }

    @JavascriptInterface
    public void ready() {
        main.post(() -> {
            if (pendingKind != null) { String k = pendingKind, q = pendingQuery; pendingKind = pendingQuery = null; voice(k, q); }
        });
    }

    @JavascriptInterface
    public void state(String json) {
        main.post(() -> {
            try {
                JSONObject o = new JSONObject(json);
                String st = o.optString("state");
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
    public void end() { main.post(this::idle); }

    private void idle() {
        session.setPlaybackState(new PlaybackState.Builder().setActions(ALWAYS)
                .setState(PlaybackState.STATE_NONE, 0, 0f, SystemClock.elapsedRealtime()).build());
        session.setMetadata(null);
    }

    void release() { session.setActive(false); session.release(); }
}
