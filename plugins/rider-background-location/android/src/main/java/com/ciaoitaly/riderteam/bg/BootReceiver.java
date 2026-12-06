package com.ciaoitaly.riderteam.bg;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

/**
 * Restarts the foreground location service after a phone reboot, but
 * only if Delivery was ON when the phone was switched off (the running
 * flag + params are persisted in SharedPreferences by the plugin).
 *
 * Also restarts after an app update (MY_PACKAGE_REPLACED — the OS kills
 * the :bg service process on update and does NOT restart a START_STICKY
 * service on its own) and on QUICKBOOT_POWERON (fired by some devices
 * instead of BOOT_COMPLETED).
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !"android.intent.action.QUICKBOOT_POWERON".equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) return;
        SharedPreferences prefs = context.getSharedPreferences(
                RiderBackgroundLocationPlugin.PREFS, Context.MODE_PRIVATE);
        if (!prefs.getBoolean(RiderBackgroundLocationPlugin.KEY_RUNNING, false)) return;
        Intent svc = new Intent(context, RiderLocationService.class);
        svc.setAction(RiderLocationService.ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(svc);
        } else {
            context.startService(svc);
        }
    }
}
