package com.viberific.flix.car;

import android.content.Intent;
import android.content.pm.ApplicationInfo;

import androidx.annotation.NonNull;
import androidx.car.app.CarAppService;
import androidx.car.app.Screen;
import androidx.car.app.Session;
import androidx.car.app.validation.HostValidator;

/**
 * Flix on the car screen (Android Auto), for a car that is standing still. This is the only entry point of the car
 * side of the app; the phone and TV app (MainActivity) never touches it and works the same without it.
 */
public class FlixCarService extends CarAppService {
    /** How many car screens have a page open (FlixScreen); main thread only. */
    static int openScreens;

    /** Whether a car screen is showing Flix now, so the phone app does not pause the WebViews' timers under it. */
    public static boolean carScreenOpen() { return openScreens > 0; }

    @NonNull
    @Override
    public HostValidator createHostValidator() {
        // The service is exported, and a host that binds to it gets the signed-in page's pictures and can send it taps.
        // So only the real car hosts may: Android Auto and Android Automotive, as Google signs them (the Car App
        // Library's own list). Android Auto's developer mode and the Desktop Head Unit run through Android Auto itself,
        // so they pass too; a debuggable build (a local one) takes any host, for other test hosts.
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            return HostValidator.ALLOW_ALL_HOSTS_VALIDATOR;
        }
        return new HostValidator.Builder(getApplicationContext())
                .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
                .build();
    }

    @NonNull
    @Override
    public Session onCreateSession() {
        return new Session() {
            @NonNull
            @Override
            public Screen onCreateScreen(@NonNull Intent intent) {
                return new FlixScreen(getCarContext());
            }
        };
    }
}
