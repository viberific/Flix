package com.viberific.flix;

/**
 * When to ask about a waiting update: once every time the app is opened, until it is installed. Saying no only puts it
 * off to the next opening.
 *
 * An opening is a start of the app, or a return to it from out of sight (Home, another app, standby). Coming back from the
 * screen that asked -- Android's install prompt, its "install unknown apps" screen, Play's update screen -- is not one: if
 * it were, a no would bring the same question straight back, for ever. Neither is moving around inside the app, nor an
 * overlay closing over it.
 *
 * MainActivity reports what happens to it; Updater (the sideload build) and PlayUpdates (the Play build) ask when due.
 * No Android classes in here, so the tests run it as it is (test/android-app.test.ts).
 */
final class UpdateAsk {
    /** What is being asked, on a screen that is not Flix's own: nothing, whether to install, or the right to install. */
    static final int NOTHING = 0, INSTALL = 1, PERMISSION = 2;

    private static int asking = NOTHING;
    /** The app was opened and that opening has not been used to look for an update yet. */
    private static boolean due;
    private static boolean onScreen;
    /** Between onStart and onResume. */
    private static boolean starting;

    private UpdateAsk() {}

    /**
     * onCreate. before: what was being asked when the system closed the app behind the question (a TV short of memory
     * does, and so does Android 11 when the right to install is given), so that coming back from it still counts as that.
     */
    static synchronized void created(int before) { asking = before; }

    /** onStart */
    static synchronized void started() {
        onScreen = starting = true;
        if (asking == NOTHING) due = true;
    }

    /**
     * onNewIntent: opened from the launcher, so an opening even if the app was left with the question still up. It comes
     * just before onStart up to Android 9 and just after it since; an intent for an app already in front opens nothing.
     */
    static synchronized void launched() { if (starting || !onScreen) due = true; }

    /** onResume: whatever was being asked is off the screen now. Returns what that was. */
    static synchronized int resumed() {
        int was = asking;
        asking = NOTHING;
        starting = false;
        return was;
    }

    /** onStop */
    static synchronized void stopped() { onScreen = starting = false; }

    static synchronized boolean onScreen() { return onScreen; }

    static synchronized int asking() { return asking; }

    /** True once for each opening. */
    static synchronized boolean take() {
        boolean was = due;
        due = false;
        return was;
    }

    /** This opening's question could not be put (an episode was opened meanwhile), or can go on: it is due again. */
    static synchronized void again() { due = true; }

    /** The question goes on screen now, and that settles this opening. */
    static synchronized void asked(int what) {
        asking = what;
        due = false;
    }
}
