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
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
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
