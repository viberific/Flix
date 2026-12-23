package com.viberific.flix;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Flix as an app: a full-screen WebView on the Flix server, so it is exactly the web app, with nothing to keep in step.
 * The one native part is the picture of an episode whose sound a WebView cannot play (AC-3 / E-AC-3): on a TV that goes
 * to ExoPlayer under the page (NativeVideo), and the page's own controls drive it.
 * The first launch asks for the server's address and remembers it; the Menu key (or a server that cannot be reached)
 * brings that screen back. On a TV the web app is told it is on a TV, so it switches to its remote-friendly layout.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "flix", KEY_URL = "server", KEY_ASKING = "update_asking";
    /** The family's own Flix, filled in on the setup screen so the first launch is one press of Connect. */
    private static final String DEFAULT_URL = "http://10.0.0.247:8096";
    private static final int BG = 0xFF090B0F;

    private FrameLayout root;
    private FrameLayout stage;
    private WebView web;
    private NativeVideo nativeVideo;
    private FlixMedia media;
    private View setup, fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    /** The server's own pages: the only ones kept in the WebView and given the bridges (see PageTrust). */
    private final PageTrust trust = new PageTrust();
    /** FlixNative and FlixMedia, for the server's main frame only (see PageBridge). */
    private PageBridge bridge;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        UpdateAsk.created(state == null ? UpdateAsk.NOTHING : state.getInt(KEY_ASKING, UpdateAsk.NOTHING));
        // The screen is kept on only while an episode plays (FlixMedia), not whenever the app is open: a TV left on the
        // home screen must still reach its screensaver and standby, and a phone must still sleep.
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        setContentView(root);
        immersive();
        registerBack();

        String url = prefs().getString(KEY_URL, null);
        if (url == null) showSetup(null);
        else openFlix(url, state);
        if (state == null) handleVoice(getIntent());
    }

    /** Opened again while it runs (singleTask): a voice request ("Play ... on Flix") arrives here. */
    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        UpdateAsk.launched();
        setIntent(intent);
        handleVoice(intent);
    }

    /**
     * Google Assistant naming a show: "Play Severance on Flix" (MEDIA_PLAY_FROM_SEARCH) or "Search for The Bear on Flix"
     * (SEARCH). Handed to the page (FlixMedia.voice), which plays it or opens search; with no server set up yet there is
     * nothing to hand it to, and the setup screen stays.
     */
    private void handleVoice(android.content.Intent intent) {
        if (intent == null || media == null) return;
        String action = intent.getAction(), query = intent.getStringExtra(android.app.SearchManager.QUERY);
        if (android.provider.MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH.equals(action)) media.voice("play", query);
        else if (android.content.Intent.ACTION_SEARCH.equals(action)) media.voice("search", query);
    }

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, MODE_PRIVATE); }

    private boolean isTv() {
        UiModeManager ui = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
        return ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION;
    }

    /**
     * The TV's user agent. A WebView's own one names the set's model and carries the old "Version/4.0" token, and the WebView
     * sends it from every frame, YouTube's embedded player included: from those YouTube files the set as a TV ("platform":
     * "TV"), and for many models as the long-retired stock "Android Webkit 4.0" browser rather than Chrome. That is not
     * what it serves the phone (Chrome, mobile), where the row trailers play; on the TV the card opened round the still
     * and the trailer never came. So the TV says it is the Chrome it really is, with no model and no Version/4.0 --
     * which YouTube reads as Chrome on a mobile device, like the phone -- and keeps the "Android TV FlixApp" ending
     * that every version of the web app (index.html and app.js) recognises a TV by.
     */
    static String tvUserAgent(String stock) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("Chrome/([0-9.]+)").matcher(stock == null ? "" : stock);
        String chrome = m.find() ? m.group(1) : "120.0.0.0";
        return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome + " Safari/537.36 Android TV FlixApp";
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void openFlix(String url, Bundle state) {
        if (setup != null) { root.removeView(setup); setup = null; }
        trust.reset(url);
        if (web == null) {
            web = new WebView(this);
            web.setBackgroundColor(BG);
            WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setDatabaseEnabled(true);
            // Autoplay without a gesture: the trailer previews (a row's card and the billboard) start on a five-second timer
            // with no button pressed, and Android's default is to block exactly that. Before this the episode's intro chime and
            // the next episode autoplay were silent, and a trailer on the television never started at all.
            s.setMediaPlaybackRequiresUserGesture(false);
            s.setLoadWithOverviewMode(true);
            s.setUseWideViewPort(true);
            web.setOverScrollMode(View.OVER_SCROLL_NEVER); // no glow at the ends of a long page
            // The page is drawn edge to edge (see the immersive flags further down), so on a phone it ran under the
            // status bar and the camera cutout and the search bar sat behind them. Padding the WebView itself does not
            // move its content -- a WebView lays the page out across its whole width whatever its padding -- so the
            // WebView goes inside a wrapper and the wrapper is padded: then the view really is narrower and the page is
            // laid out inside it. All four sides, because this app is used sideways as much as upright; on a television
            // every inset is zero, so the picture keeps the whole screen. The native video view is a sibling of the
            // wrapper, added straight to root, so a fullscreen film is never letterboxed.
            stage = new FrameLayout(this);
            stage.setBackgroundColor(BG);
            stage.setOnApplyWindowInsetsListener((view, insets) -> {
                int top, bottom, left, right;
                if (Build.VERSION.SDK_INT >= 30) {
                    // Ignoring visibility: a status bar swiped in over a fullscreen page must not re-lay out the page
                    // under it and back again, which is what made the picture jump on a phone.
                    android.graphics.Insets bars = insets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars());
                    android.graphics.Insets cut = insets.getInsets(WindowInsets.Type.displayCutout());
                    top = Math.max(bars.top, cut.top);
                    bottom = Math.max(bars.bottom, cut.bottom);
                    left = Math.max(bars.left, cut.left);
                    right = Math.max(bars.right, cut.right);
                } else {
                    // Before Android 11 the cutout is asked for separately, and in fullscreen the system-bar inset is
                    // often zero where the cutout's is not.
                    top = insets.getSystemWindowInsetTop();
                    bottom = insets.getSystemWindowInsetBottom();
                    left = insets.getSystemWindowInsetLeft();
                    right = insets.getSystemWindowInsetRight();
                    if (Build.VERSION.SDK_INT >= 28 && insets.getDisplayCutout() != null) {
                        android.view.DisplayCutout c = insets.getDisplayCutout();
                        top = Math.max(top, c.getSafeInsetTop());
                        bottom = Math.max(bottom, c.getSafeInsetBottom());
                        left = Math.max(left, c.getSafeInsetLeft());
                        right = Math.max(right, c.getSafeInsetRight());
                    }
                }
                if (view.getPaddingTop() != top || view.getPaddingBottom() != bottom
                        || view.getPaddingLeft() != left || view.getPaddingRight() != right) {
                    view.setPadding(left, top, right, bottom);
                }
                return insets;
            });
            if (isTv()) s.setUserAgentString(tvUserAgent(s.getUserAgentString()));
            else s.setUserAgentString(s.getUserAgentString() + " FlixApp");
            CookieManager.getInstance().setAcceptCookie(true);
            CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);

            web.setWebViewClient(new WebViewClient() {
                // Only the server's own pages stay inside the app (sign-in links included, which are the server's). Any
                // other address -- "Find it on YouTube", a link with target="_blank" -- opens in the system browser
                // instead of replacing the app in its own WebView, where it would also have been given the bridges.
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                    if (trust.keeps(req)) { bridge.syncDuringNavigation(); return false; }
                    openOutside(req.getUrl());
                    return true;
                }

                // Android 6, whose WebView calls only this one and cannot say whether it is a redirect.
                @SuppressWarnings("deprecation")
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    if (trust.keeps(url, false)) { bridge.syncDuringNavigation(); return false; }
                    openOutside(Uri.parse(url));
                    return true;
                }

                @Override
                public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                    // A new page has no player open: whatever the last one reported is over.
                    if (media != null) media.pageChanged();
                }

                @Override
                public void onPageCommitVisible(WebView view, String url) { bridge.pageCommitted(url); }

                @Override
                public void onPageFinished(WebView view, String url) {
                    trust.loaded();
                    bridge.pageFinished(url);
                }

                @Override
                public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                    if (req.isForMainFrame()) showSetup("Couldn’t reach Flix at " + req.getUrl() + " (" + err.getDescription() + ").");
                }
            });
            web.setWebChromeClient(new WebChromeClient() {
                // Video fullscreen (requestFullscreen) shows the element's view over everything else.
                @Override
                public void onShowCustomView(View view, CustomViewCallback cb) {
                    if (fullscreenView != null) { cb.onCustomViewHidden(); return; }
                    fullscreenView = view; fullscreenCallback = cb;
                    root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                    immersive();
                }

                @Override
                public void onHideCustomView() { leaveFullscreen(); }

                // A <video> with no picture of its own is given this one by the WebView: by default a low-res grey play button,
                // which showed through while an episode loaded. Fully transparent instead, so the player's own black is all there is.
                @Override
                public android.graphics.Bitmap getDefaultVideoPoster() {
                    return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888);
                }
            });
            root.addView(stage, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            stage.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            stage.requestApplyInsets(); // the padding above is set the moment the window reports its insets
            // The TV's own player, for the files a WebView cannot play the sound of (AC-3 / E-AC-3): see NativeVideo.
            nativeVideo = new NativeVideo(this, root, stage, web, BG, isTv(), trust);
            // The media session: Google Assistant and the system's media controls (see FlixMedia).
            media = new FlixMedia(this, web, trust);
            // Both reach the server's main frame and nothing else -- not the trailer frames inside it (see PageBridge).
            bridge = new PageBridge(this, web, trust);
            bridge.add("FlixNative", nativeVideo.calls, nativeVideo);
            bridge.add("FlixMedia", media.calls, media);
            web.requestFocus();
        }
        // The bridges' origin rules follow the server this is pointed at, before anything of it loads.
        bridge.sync();
        // A page restored from before the app was closed is kept only if it is the server's own; anything else (an old
        // outside page, or a server the app has since been pointed away from) starts again from the server.
        android.webkit.WebBackForwardList restored = state == null ? null : web.restoreState(state);
        android.webkit.WebHistoryItem item = restored == null ? null : restored.getCurrentItem();
        if (item == null || !trust.owns(item.getUrl())) {
            trust.loading();
            web.loadUrl(url);
        }
    }

    /** An address that is not the server's: the system browser, or a word on why not (a TV often has no browser). */
    private void openOutside(Uri uri) {
        try {
            startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, uri).addCategory(android.content.Intent.CATEGORY_BROWSABLE));
        } catch (Exception e) {
            Toast.makeText(this, "There is no browser on this device to open " + (uri.getHost() == null ? uri : uri.getHost()) + ".", Toast.LENGTH_LONG).show();
        }
    }

    private void leaveFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
        fullscreenCallback = null;
        immersive();
    }

    /** The "where is your Flix?" screen: one field and a button, sized for a TV and usable with a remote. */
    private void showSetup(String error) {
        if (setup != null) root.removeView(setup);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BG);
        int pad = dp(32);
        box.setPadding(pad, pad, pad, pad);

        TextView title = text("Flix", 40, Color.WHITE);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        box.addView(title);
        TextView hint = text("Enter the address of your Flix server, the same one you open in a browser.", 18, 0xFFB8BCC6);
        hint.setPadding(0, dp(12), 0, dp(20));
        box.addView(hint);
        if (error != null) {
            TextView err = text(error, 16, 0xFFFF8A80);
            err.setPadding(0, 0, 0, dp(16));
            box.addView(err);
        }

        EditText field = new EditText(this);
        field.setSingleLine(true);
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        field.setImeOptions(EditorInfo.IME_ACTION_GO);
        field.setHint(DEFAULT_URL);
        field.setHintTextColor(0xFF6B7080);
        field.setTextColor(Color.WHITE);
        field.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        field.setText(prefs().getString(KEY_URL, DEFAULT_URL));
        field.setSelection(field.getText().length());
        field.setBackground(rounded(0xFF1A1E27, 0xFF3A3F4B));
        field.setPadding(dp(16), dp(12), dp(16), dp(12));
        box.addView(field, new LinearLayout.LayoutParams(Math.min(dp(560), getResources().getDisplayMetrics().widthPixels - 2 * pad), ViewGroup.LayoutParams.WRAP_CONTENT));

        Button go = new Button(this);
        go.setText("Connect");
        go.setAllCaps(false);
        go.setTextColor(Color.WHITE);
        go.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        go.setBackground(rounded(0xFFFF3D6E, 0));
        go.setPadding(dp(32), dp(12), dp(32), dp(12));
        // On a television the remote's focus must be unmistakable: the button lifts and gains a white edge, not just a
        // slight dimming.
        go.setOnFocusChangeListener((v, focused) -> {
            v.setAlpha(focused ? 1f : 0.85f);
            v.setScaleX(focused ? 1.05f : 1f);
            v.setScaleY(focused ? 1.05f : 1f);
            v.setBackground(rounded(0xFFFF3D6E, focused ? 0xFFFFFFFF : 0));
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(20);
        box.addView(go, lp);

        Runnable connect = () -> {
            String url = normalize(field.getText().toString());
            if (url == null) { field.setError("Enter an address like " + DEFAULT_URL); return; }
            prefs().edit().putString(KEY_URL, url).apply();
            if (web != null) web.clearHistory();
            openFlix(url, null);
        };
        go.setOnClickListener(v -> connect.run());
        field.setOnEditorActionListener((v, action, ev) -> { connect.run(); return true; });

        setup = box;
        root.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        (field.getText().length() > 0 ? go : field).requestFocus();
    }

    private static String normalize(String raw) {
        String s = raw.trim();
        if (s.isEmpty()) return null;
        if (!s.matches("(?i)^https?://.*")) s = "http://" + s;
        Uri u = Uri.parse(s);
        if (u.getHost() == null || u.getHost().isEmpty()) return null;
        return s.endsWith("/") ? s : s + "/";
    }

    private TextView text(String s, int sp, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        return t;
    }

    private GradientDrawable rounded(int fill, int stroke) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp(12));
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    @SuppressWarnings("deprecation")
    private void immersive() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) immersive();
    }

    /**
     * The remote's OK, as it really goes down and comes up, told to the page (window.__flixOk) before the WebView has it.
     * Holding OK on a show plays its trailer, and that needs the moment the button went down: on a Google TV the WebView
     * handed the page OK's keydown only when the button was let go, so a hold looked like a tap. The key still goes on to
     * the WebView as usual; the page swallows it when it has used the press itself.
     */
    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        int code = e.getKeyCode();
        boolean ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER || code == KeyEvent.KEYCODE_NUMPAD_ENTER;
        if (ok && web != null && setup == null && fullscreenView == null) {
            if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) web.evaluateJavascript("window.__flixOk&&window.__flixOk(true)", null);
            else if (e.getAction() == KeyEvent.ACTION_UP) web.evaluateJavascript("window.__flixOk&&window.__flixOk(false)", null);
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_MENU && setup == null) { showSetup(null); return true; }
        return super.onKeyDown(code, e);
    }

    /**
     * Android 13+ with predictive back turned on -- which targetSdk 36 (the Play build) makes the default on Android 16 --
     * never calls onBackPressed: the system just closes the app. A registered callback is the only way to see the press
     * there. On older targets the callback is not used and onBackPressed below runs instead; handleBack ignores a second
     * call for the same press in case a device delivers both.
     */
    private Object backCallback;

    private void registerBack() {
        if (Build.VERSION.SDK_INT < 33 || backCallback != null) return;
        android.window.OnBackInvokedCallback cb = this::handleBack;
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, cb);
        backCallback = cb;
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() { handleBack(); }

    private long lastBack, exitArmedAt;

    private void handleBack() {
        long now = android.os.SystemClock.uptimeMillis();
        if (now - lastBack < 150) return; // the same press arriving by both routes
        lastBack = now;
        if (fullscreenView != null) { leaveFullscreen(); return; }
        if (setup != null && web != null && prefs().getString(KEY_URL, null) != null) { root.removeView(setup); setup = null; web.requestFocus(); return; }
        if (web == null) { leaveApp(); return; }
        // The page gets Back first. A WebView never hands the Back key to the page as a key press, so with the
        // captions list open Back went straight past it and out of the episode, leaving the player's bar to be
        // cleared by opening the episode again. The player answers true when it used the press (it closed a list,
        // or left for the show's page); anything else is the browser's ordinary back.
        web.evaluateJavascript("(function(){try{return !!(window.__flixBack&&window.__flixBack())}catch(e){return false}})()", result -> {
            if ("true".equals(result) || web == null) return;
            if (web.canGoBack()) { web.goBack(); return; }
            // Nothing behind this page in the WebView's history. That happens more than it should: the WebView skips
            // history entries a page added without a tap, which is how the web app's own "stay in the app" entries are
            // made. So the app decides here instead of the history: anywhere but the home screen, Back goes home.
            String url = web.getUrl();
            String hash = url == null || url.indexOf('#') < 0 ? "" : url.substring(url.indexOf('#'));
            if (!hash.isEmpty() && !hash.equals("#") && !hash.equals("#/")) {
                web.evaluateJavascript("location.replace('#/')", null);
                return;
            }
            // At home with nowhere further back: a second press within two seconds leaves, so one stray press never
            // closes Flix but the app is not a trap either.
            if (now - exitArmedAt < 2000) { leaveApp(); return; }
            exitArmedAt = now;
            Toast.makeText(this, "Press Back again to leave Flix", Toast.LENGTH_SHORT).show();
        });
    }

    /** Leave the way Android 12+ leaves a launcher app: to the background, so coming back opens Flix where it was. */
    private void leaveApp() {
        if (!moveTaskToBack(true)) finish();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putInt(KEY_ASKING, UpdateAsk.asking());
        if (web != null) web.saveState(out);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush(); // keep the sign-in if the TV kills the app in the background
        if (web != null) web.onPause();
    }

    /**
     * Out of sight, nothing plays: the native player is held paused (NativeVideo.onStop) and the page pauses its episode
     * and any trailer. A WebView keeps the page's scripts running in the background and does not reliably pause its own
     * media there, so without this an episode closed by Home or by Back out of the app could carry on -- or start again
     * from a retry -- with its sound playing and nothing on screen to stop it.
     */
    @Override
    protected void onStop() {
        if (nativeVideo != null) nativeVideo.onStop();
        if (media != null) media.setVisible(false);
        // Once the page has paused, its timers stop too, so nothing polls the server for a screen nobody sees. Not while
        // the car screen is open: pauseTimers holds every WebView in the app, and the car's is one of them.
        if (web != null) web.evaluateJavascript("(function(){try{window.__flixAway&&window.__flixAway()}catch(e){}"
                + "document.querySelectorAll('video,audio').forEach(function(m){try{m.pause()}catch(e){}})})()",
                done -> { if (web != null && !isStarted && !com.viberific.flix.car.FlixCarService.carScreenOpen()) web.pauseTimers(); });
        isStarted = false;
        UpdateAsk.stopped();
        super.onStop();
    }

    /** Between onStart and onStop: the pause above must not land after the app is back on screen. */
    private boolean isStarted;

    @Override
    protected void onStart() {
        super.onStart();
        isStarted = true;
        UpdateAsk.started(); // the app was opened: a waiting update is asked about again (onResume)
        if (web != null) web.resumeTimers();
        if (media != null) media.setVisible(true);
        if (nativeVideo != null) nativeVideo.onStart();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        if (BuildConfig.SELF_UPDATE) { // the sideload build updates itself from GitHub releases
            Updater.showPendingMessage(this);
            Updater.check(this);
        } else { // the Play build asks Play, which installs a newer release from the testing track right away
            PlayUpdates.check(this);
        }
    }

    @Override
    protected void onDestroy() {
        if (nativeVideo != null) { nativeVideo.destroy(); nativeVideo = null; }
        if (media != null) { media.release(); media = null; }
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}
