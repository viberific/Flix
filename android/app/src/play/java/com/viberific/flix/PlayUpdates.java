package com.viberific.flix;

import android.app.Activity;
import android.util.Log;

import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.UpdateAvailability;

/**
 * The Play build's updates. Play's own background auto-update can take a day (it waits for Wi-Fi, charging and an idle
 * phone), so on every return to the app this asks Play whether the internal testing track has a newer Flix, and if it
 * does, starts Play's own full-screen update right away: it downloads, installs and reopens Flix. An update that was
 * already under way (the app was left mid-update) is picked back up. Nothing here runs in the sideload build, which
 * updates itself from GitHub (Updater).
 */
public final class PlayUpdates {
    private static final String TAG = "FlixPlayUpdates";
    private static final int REQUEST = 7311;
    /** Asking Play costs nothing, but a person who said "not now" should not be asked again on every resume. */
    private static final long EVERY_MS = 30 * 60 * 1000;
    private static long lastAsked;

    private PlayUpdates() {}

    public static void check(Activity a) {
        AppUpdateManager m;
        try { m = AppUpdateManagerFactory.create(a); } catch (Exception e) { Log.w(TAG, "no Play update service: " + e); return; }
        m.getAppUpdateInfo().addOnSuccessListener((AppUpdateInfo info) -> {
            int avail = info.updateAvailability();
            boolean resume = avail == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS;
            boolean fresh = avail == UpdateAvailability.UPDATE_AVAILABLE && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE);
            if (!resume && !fresh) return;
            long now = System.currentTimeMillis();
            if (!resume && now - lastAsked < EVERY_MS) return;
            if (a.isFinishing()) return;
            lastAsked = now;
            Log.i(TAG, "update to versionCode " + info.availableVersionCode() + (resume ? " (resuming)" : ""));
            try {
                m.startUpdateFlowForResult(info, a, AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(), REQUEST);
            } catch (Exception e) {
                Log.w(TAG, "could not start the update: " + e);
            }
        }).addOnFailureListener((Exception e) -> Log.i(TAG, "Play has no update information: " + e));
    }
}
