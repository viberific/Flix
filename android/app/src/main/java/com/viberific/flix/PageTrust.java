package com.viberific.flix;

import android.net.Uri;
import android.os.Build;
import android.webkit.WebResourceRequest;

import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Which pages are the app: the Flix server it is pointed at, and nothing else. A WebView hands its JavaScript bridges
 * (FlixNative, FlixMedia, FlixCar) to whatever page it shows, so an outside page loaded into it -- "Find it on YouTube",
 * any link with target="_blank" -- would have replaced the app and been given its bridges. The app keeps only the
 * server's pages in its WebView, sends every other address to the system browser, and each bridge call checks that the
 * page is still the server's.
 *
 * The server can answer its own address with a redirect to another one (PUBLIC_URL, see src/server.ts), so an origin
 * reached by a redirect of the main page, or while the app's own load of the server is under way, counts as the server's
 * too. Main-thread only, like the WebView itself.
 */
public final class PageTrust {
    private final Set<String> origins = new HashSet<>();
    private String server;
    private boolean appLoad;

    /** The server the app is pointed at (the address from the setup screen). Forgets every other origin if it changed. */
    public void reset(String serverUrl) {
        if (serverUrl != null && serverUrl.equals(server)) return;
        server = serverUrl;
        origins.clear();
        String o = origin(serverUrl);
        if (o != null) origins.add(o);
    }

    /** The app itself is about to load the server (WebView.loadUrl): redirects until that page has finished are the server's. */
    public void loading() { appLoad = true; }

    /** A main-frame page finished loading: whatever it was, the app's own load is over. */
    public void loaded() { appLoad = false; }

    /** Whether a page at this address is one of the server's own. */
    public boolean owns(String url) {
        String o = origin(url);
        return o != null && origins.contains(o);
    }

    /**
     * Whether a navigation stays in the WebView. Frames inside the page (an embedded trailer) are the page's business;
     * a main-frame navigation stays only when it is to the server, or is the server's own redirect.
     */
    public boolean keeps(WebResourceRequest req) {
        if (!req.isForMainFrame()) return true;
        boolean redirect = Build.VERSION.SDK_INT >= 24 && req.isRedirect();
        return keeps(req.getUrl().toString(), redirect);
    }

    /** The same, for Android 6, whose WebView does not say whether a navigation is a redirect. */
    public boolean keeps(String url, boolean redirect) {
        if (owns(url)) return true;
        String o = origin(url);
        if (o == null) return false;
        // Every main-frame navigation that is not the server's is turned away before it is requested, so a redirect in
        // the main frame can only be the answer to a request that went to the server.
        if (redirect || appLoad) { origins.add(o); return true; }
        return false;
    }

    /** scheme://host:port, lower case, with the scheme's default port filled in; null for anything but http(s). */
    public static String origin(String url) {
        if (url == null) return null;
        Uri u = Uri.parse(url);
        String scheme = u.getScheme(), host = u.getHost();
        if (scheme == null || host == null || host.isEmpty()) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        int port = u.getPort();
        if (port < 0) port = scheme.equals("https") ? 443 : 80;
        return scheme + "://" + host.toLowerCase(Locale.ROOT) + ":" + port;
    }
}
