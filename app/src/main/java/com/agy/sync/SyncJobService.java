package com.agy.sync;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Battery-safe, Doze-aware periodic background sync job backed by Android's native JobScheduler.
 * Survives app backgrounding and device reboots (RECEIVE_BOOT_COMPLETED) so chats and projects
 * keep syncing reliably without draining battery.
 */
public final class SyncJobService extends JobService {

    private static final String TAG = "SyncJobService";
    public static final int JOB_ID = 45173;
    private static final long MIN_PERIODIC_MS = 15L * 60L * 1000L;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    public static void scheduleOrCancel(Context context, SyncConfig cfg) {
        try {
            JobScheduler js = (JobScheduler) context.getApplicationContext()
                    .getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            if (cfg == null || !cfg.autoSyncEnabled) {
                js.cancel(JOB_ID);
                return;
            }
            long intervalMs = Math.max(MIN_PERIODIC_MS, Math.max(1L, (long) cfg.autoSyncIntervalMinutes) * 60L * 1000L);
            ComponentName cn = new ComponentName(context.getApplicationContext(), SyncJobService.class);
            JobInfo.Builder b = new JobInfo.Builder(JOB_ID, cn)
                    .setPeriodic(intervalMs)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true);
            js.schedule(b.build());
        } catch (Throwable t) {
            Log.w(TAG, "Failed scheduling SyncJobService: " + t.getMessage());
        }
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    SyncManager mgr = SyncManager.getInstance(getApplicationContext());
                    mgr.runBackgroundAutoSyncBlocking();
                } catch (Throwable t) {
                    Log.w(TAG, "Background sync job failed: " + t.getMessage());
                } finally {
                    jobFinished(params, false);
                }
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        try {
            SyncManager.getInstance(getApplicationContext()).cancelSync();
        } catch (Throwable ignored) {
        }
        return true;
    }
}
