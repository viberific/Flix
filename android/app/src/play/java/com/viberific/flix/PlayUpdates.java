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
 * phone), so every time the app is opened this asks Play whether the internal testing track has a newer Flix, and if it
 * does, starts Play's own full-screen update right away: it downloads, installs and reopens Flix. Saying no there puts it
 * off to the next opening (UpdateAsk), and it never comes up over an open episode. An update that was already under way
 * (the app was left mid-update) is picked back up. Nothing here runs in the sideload build, which
 * updates itself from GitHub (Updater).
 */
public final class PlayUpdates {
    private static final String TAG = "FlixPlayUpdates";
    private static final int REQUEST = 7311;

    private PlayUpdates() {}

    public static void check(Activity a) {
        UpdateAsk.resumed();
        boolean opened = UpdateAsk.take();
        AppUpdateManager m;
        try { m = AppUpdateManagerFactory.create(a); } catch (Exception e) { Log.w(TAG, "no Play update service: " + e); return; }
        m.getAppUpdateInfo().addOnSuccessListener((AppUpdateInfo info) -> {
            int avail = info.updateAvailability();
            boolean resume = avail == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS;
            boolean fresh = avail == UpdateAvailability.UPDATE_AVAILABLE && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE);
            if (!resume && !fresh) return;
            if (!resume && (!opened || Updater.watching)) return;
            if (a.isFinishing() || !UpdateAsk.onScreen()) return;
            Log.i(TAG, "update to versionCode " + info.availableVersionCode() + (resume ? " (resuming)" : ""));
            UpdateAsk.asked(UpdateAsk.INSTALL);
            try {
                m.startUpdateFlowForResult(info, a, AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(), REQUEST);
            } catch (Exception e) {
                UpdateAsk.resumed(); // nothing went on screen
                Log.w(TAG, "could not start the update: " + e);
            }
        }).addOnFailureListener((Exception e) -> Log.i(TAG, "Play has no update information: " + e));
    }
}
