package ai.pig.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * PigKeepAliveService — ADR-0010 移动端两层结构的原生前台保活壳。
 * 负责前台服务通知、PARTIAL_WAKE_LOCK 与 Termux 执行环境拉起/看门狗；不跑通用大模型。
 */
class PigKeepAliveService : Service() {

    companion object {
        private const val CHANNEL_ID = "pig_grid_keepalive"
        private const val NOTIFICATION_ID = 4101
        private const val WAKELOCK_TAG = "ai.pig.mobile:grid_keepalive"

        const val EXTRA_DATA_DIR = "ai.pig.mobile.extra.DATA_DIR"
        const val EXTRA_AUTO_START_TERMUX = "ai.pig.mobile.extra.AUTO_START_TERMUX"
        const val DEFAULT_TERMUX_HOME = "/data/data/com.termux/files/home"

        fun start(context: Context, dataDir: String, autoStartTermux: Boolean = true) {
            val i = Intent(context, PigKeepAliveService::class.java).apply {
                putExtra(EXTRA_DATA_DIR, dataDir)
                putExtra(EXTRA_AUTO_START_TERMUX, autoStartTermux)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(i)
            else context.startService(i)
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var termuxLaunched = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(NOTIFICATION_ID, buildNotification("PIG Grid 节点运行中"))
        acquireWakeLock()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val dataDir = intent?.getStringExtra(EXTRA_DATA_DIR) ?: DEFAULT_TERMUX_HOME
        val autoStartTermux = intent?.getBooleanExtra(EXTRA_AUTO_START_TERMUX, true) ?: true
        if (autoStartTermux && !termuxLaunched) {
            termuxLaunched = TermuxCommandBridge.launch(
                this,
                TermuxCommandBridge.buildStartPigIntent(DEFAULT_TERMUX_HOME, dataDir, arrayOf("--port", "17890"))
            )
        }
        return START_STICKY
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // START_STICKY lets Android recreate the shell after task swipe if system policy permits
        super.onTaskRemoved(rootIntent)
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKELOCK_TAG).apply {
            setReferenceCounted(false)
            acquire(10 * 60 * 60 * 1000L) // 10h upper safety bound, renewed on service restart
        }
    }

    private fun releaseWakeLock() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: RuntimeException) {}
        wakeLock = null
    }

    private fun buildNotification(text: String): Notification {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(CHANNEL_ID, "PIG Grid 节点保活", NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            nm.createNotificationChannel(ch)
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(this, CHANNEL_ID)
                      else Notification.Builder(this)
        return builder
            .setContentTitle("PIG Grid")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .build()
    }
}
