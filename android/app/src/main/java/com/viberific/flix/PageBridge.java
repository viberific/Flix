package com.viberific.flix;

import android.annotation.SuppressLint;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebView;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * The app's JavaScript bridges (FlixNative, FlixMedia, FlixCar), given to the Flix server's own page and to nothing else.
 *
 * WebView.addJavascriptInterface hands its object to EVERY frame of every page, so the trailer iframes inside the server's
 * page (YouTube) could call the bridges too, and a call cannot tell which frame made it. Where the WebView can
 * (WebViewFeature.WEB_MESSAGE_LISTENER), each bridge is instead a message listener (WebViewCompat.addWebMessageListener)
 * whose port is injected only into frames of the server's origins (PageTrust), and a message is followed only when it
 * comes from the main frame of one of them: another frame never even sees the port. The page turns the ports back into
 * the objects it calls with a small shim (assets/flix-bridge.js), injected before the page's own scripts where the WebView
 * can (DOCUMENT_START_SCRIPT), after the page loads otherwise, and run again by public/nativevideo.js -- so the page's
 * calling code is the same either way, and a server whose web app predates the shim still works with this app.
 *
 * A WebView without message listeners (an old Android TV whose WebView is never updated) keeps the JavaScript interfaces
 * as before: every call still checks that the main page is the server's (PageTrust), though a frame inside it can call.
 *
 * The origin rules follow PageTrust: they are set again when the app is pointed at another server, and when the server
 * redirects to an origin of its own (PUBLIC_URL). A port that a redirected page did not get, because its rules were set
 * after its navigation began, is given by loading that page once more. Main thread only, like the WebView.
 */
public final class PageBridge {
    private static final String TAG = "FlixBridge";
    private static final String SHIM_ASSET = "flix-bridge.js";

    /** A bridge's calls from the page, on the main thread. A call that answers (FlixNative.caps) does so through answer. */
    public interface Calls {
        void call(String method, JSONArray args, Answer answer) throws Exception;
    }

    /** The answer to one call: may be sent from any thread, once. */
    public interface Answer {
        void send(String value);
    }

    private final WebView web;
    private final PageTrust trust;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, Calls> calls = new LinkedHashMap<>();
    private final Map<String, Object> legacy = new LinkedHashMap<>();
    private final String shim;
    /** Message listeners: the ports reach only the server's frames. False: the JavaScript interfaces of before. */
    private boolean ports;
    private final boolean startScript;
    private Set<String> rules = Collections.emptySet();
    private ScriptHandler script;
    /** The rules changed while a navigation was under way (a redirect): that page is checked for its ports once it loads. */
    private boolean checkPorts;
    /** The origins already loaded again for a missing port: at most once each, so a page can never be reloaded in a loop. */
    private final Set<String> reloaded = new HashSet<>();

    public PageBridge(Context c, WebView web, PageTrust trust) {
        this.web = web;
        this.trust = trust;
        this.shim = readShim(c);
        this.ports = supported(WebViewFeature.WEB_MESSAGE_LISTENER) && shim != null;
        this.startScript = ports && supported(WebViewFeature.DOCUMENT_START_SCRIPT);
    }

    private static boolean supported(String feature) {
        try { return WebViewFeature.isFeatureSupported(feature); } catch (Throwable e) { return false; }
    }

    /** Whether the bridges are message ports that only the server's main frame can use. */
    public boolean isolated() { return ports; }

    /**
     * A bridge by the name the page uses. legacyInterface is the same object with @JavascriptInterface methods, given to
     * the page only where the WebView has no message listeners. Add every bridge before the first sync().
     */
    @SuppressLint({"JavascriptInterface", "AddJavascriptInterface"})
    public void add(String name, Calls bridge, Object legacyInterface) {
        calls.put(name, bridge);
        legacy.put(name, legacyInterface);
        if (!ports) web.addJavascriptInterface(legacyInterface, name);
    }

    /** The port a bridge's messages arrive on: window.__<name>Port in the page (see assets/flix-bridge.js). */
    static String port(String name) { return "__" + name + "Port"; }

    /** The origin rules follow PageTrust's origins: call before the app's own load of the server. */
    public void sync() { sync(false); }

    /**
     * The same, from shouldOverrideUrlLoading for a navigation that is already under way (PageTrust may just have taken a
     * redirect's origin as the server's): if that changed the rules, the page is checked for its ports once it loads.
     */
    public void syncDuringNavigation() { sync(true); }

    private void sync(boolean underWay) {
        if (!ports || calls.isEmpty()) return;
        Set<String> want = new LinkedHashSet<>();
        for (String o : trust.origins()) { String r = PageTrust.rule(o); if (r != null) want.add(r); }
        if (want.equals(rules)) return;
        try {
            unregister();
            rules = want;
            if (want.isEmpty()) return;
            for (Map.Entry<String, Calls> e : calls.entrySet()) {
                WebViewCompat.addWebMessageListener(web, port(e.getKey()), want, listener(e.getValue()));
            }
            if (startScript) script = WebViewCompat.addDocumentStartJavaScript(web, shim, want);
            if (underWay) checkPorts = true;
        } catch (Exception e) {
            // An origin the WebView will not take as a rule: keep the bridges working as they did before this class.
            Log.w(TAG, "message listeners refused (" + e + "); using JavaScript interfaces");
            unregister();
            fallBack();
        }
    }

    private void unregister() {
        if (script != null) { try { script.remove(); } catch (Exception ignored) { /* gone with the page */ } script = null; }
        if (!rules.isEmpty()) {
            for (String name : calls.keySet()) {
                try { WebViewCompat.removeWebMessageListener(web, port(name)); } catch (Exception ignored) { /* was never added */ }
            }
        }
        rules = Collections.emptySet();
    }

    @SuppressLint({"JavascriptInterface", "AddJavascriptInterface"})
    private void fallBack() {
        ports = false;
        for (Map.Entry<String, Object> e : legacy.entrySet()) web.addJavascriptInterface(e.getValue(), e.getKey());
        // Interfaces reach a page only from its next load: the page that is up gets them now.
        if (web.getUrl() != null && trust.owns(web.getUrl())) web.reload();
    }

    private WebViewCompat.WebMessageListener listener(Calls bridge) {
        return (WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy reply) -> {
            // The origin rules already keep the port out of every other origin's frames. A frame of the server's own origin
            // inside its page (it has none today) is not the page either.
            if (!isMainFrame || sourceOrigin == null || !trust.owns(sourceOrigin.toString())) return;
            try {
                String data = message == null || message.getType() != WebMessageCompat.TYPE_STRING ? null : message.getData();
                if (data == null || data.length() > 64 * 1024) return;
                JSONObject o = new JSONObject(data);
                String method = o.optString("m", "");
                JSONArray args = o.optJSONArray("a");
                bridge.call(method, args == null ? new JSONArray() : args, value -> main.post(() -> {
                    if (value == null) return;
                    try { reply.postMessage(new JSONObject().put("m", method).put("r", value).toString()); }
                    catch (Exception ignored) { /* the page is gone */ }
                }));
            } catch (Exception e) {
                Log.w(TAG, "a page message was not understood: " + e);
            }
        };
    }

    /** A main-frame page is about to be shown (onPageCommitVisible): the shim, where it could not be injected earlier. */
    public void pageCommitted(String url) {
        if (ports && !startScript && !calls.isEmpty() && url != null && trust.owns(url)) web.evaluateJavascript(shim, null);
    }

    /**
     * A main-frame page has loaded (onPageFinished). Where the shim could not be injected before the page's scripts, it is
     * run now (it leaves any bridge that is already there alone); and a page whose navigation began before its origin's
     * rules were set is loaded once more if it has no ports.
     */
    public void pageFinished(String url) {
        if (!ports || calls.isEmpty() || url == null || !trust.owns(url)) { checkPorts = false; return; }
        if (!startScript) web.evaluateJavascript(shim, null);
        if (!checkPorts) return;
        checkPorts = false;
        String first = port(calls.keySet().iterator().next());
        String origin = PageTrust.origin(url);
        web.evaluateJavascript("typeof window." + first, r -> {
            if (!"\"undefined\"".equals(r) || origin == null || !reloaded.add(origin) || web.getUrl() == null) return;
            Log.i(TAG, "reloading " + origin + " for its bridges");
            web.reload();
        });
    }

    private static String readShim(Context c) {
        try (InputStream in = c.getAssets().open(SHIM_ASSET)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toString("UTF-8");
        } catch (Exception e) {
            Log.w(TAG, "no bridge shim (" + e + "); using JavaScript interfaces");
            return null;
        }
    }
}
