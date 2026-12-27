package ai.pig.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * PigKeepAliveService — ADR-0010 移动端两层结构的原生前台保活壳。
 *
 * 职责与诚实边界（P1-AND-1 / P1-AND-2）：
 * - 原生壳（ai.pig.mobile）与 Termux（com.termux）跨 Linux UID：原生侧**没有** Termux Node 子进程的
 *   Java Process 句柄，也没有直接 stdio IPC 句柄（RUN_COMMAND 是跨应用广播，nohup 派生的进程在 Termux UID 下）。
 *   因此监管采用**应用层健康心跳**：Handler 定时（默认 15s）请求 `http://127.0.0.1:<port>/health`，
 *   校验 JSON `ok:true`（并记录 nodeId），连续失败达到阈值后经 Termux RUN_COMMAND 重新拉起，带指数退避防风暴。
 * - `termuxBackendHealthy` 只有在真实探测到 `/health` ok:true 后才置 true；拉起超时或失败保持 false 并允许后续重试。
 * - `PARTIAL_WAKE_LOCK` 使用 1h 分段超时，Handler 每 30min 检查 `isHeld` 并续期重拿，`onDestroy` 正确释放。
 * - 在本服务内真实实例化并启停 `SherpaAsrBridge`、`LoopbackAsrHttpServer`、`PowerTelemetryBridge`：
 *   - 本地鉴权 token 从 Intent/SharedPreferences 读取，首次缺失时用 SecureRandom 生成并持久化（无硬编码密钥）；
 *   - ASR 模型或官方 AAR/.so 缺失时如实记录 lastInitError，不启动伪造 modelReady 的回环服务、不崩溃；
 *   - 电源上报 URL 默认空（不乱上报），仅在配置非空时上报并附带配置的 Bearer（若有）。
 */
class PigKeepAliveService : Service() {

    companion object {
        private const val TAG = "PigKeepAlive"
        private const val CHANNEL_ID = "pig_grid_keepalive"
        private const val NOTIFICATION_ID = 4101
        private const val WAKELOCK_TAG = "ai.pig.mobile:grid_keepalive"
        private const val PREFS_NAME = "pig_shell"

        const val EXTRA_PROJECT_DIR = "ai.pig.mobile.extra.PROJECT_DIR"
        const val EXTRA_DATA_DIR = "ai.pig.mobile.extra.DATA_DIR"
        const val EXTRA_PORT = "ai.pig.mobile.extra.PORT"
        const val EXTRA_AUTO_START_TERMUX = "ai.pig.mobile.extra.AUTO_START_TERMUX"
        const val EXTRA_ASR_MODEL_DIR = "ai.pig.mobile.extra.ASR_MODEL_DIR"
        const val EXTRA_ASR_AUTH_TOKEN = "ai.pig.mobile.extra.ASR_AUTH_TOKEN"
        const val EXTRA_POWER_REPORT_URL = "ai.pig.mobile.extra.POWER_REPORT_URL"
        const val EXTRA_POWER_BEARER_TOKEN = "ai.pig.mobile.extra.POWER_BEARER_TOKEN"

        const val DEFAULT_TERMUX_HOME = TermuxCommandBridge.DEFAULT_TERMUX_HOME
        const val DEFAULT_PROJECT_DIR = TermuxCommandBridge.DEFAULT_PROJECT_DIR
        const val DEFAULT_DATA_DIR = TermuxCommandBridge.DEFAULT_DATA_DIR
        const val DEFAULT_PORT = TermuxCommandBridge.DEFAULT_PORT
        const val DEFAULT_ASR_PORT = 17895

        const val HEALTH_CHECK_INTERVAL_MS = 15_000L
        const val FAILURE_THRESHOLD = 3
        const val BASE_RESTART_DELAY_MS = 30_000L
        const val MAX_RESTART_BACKOFF_MS = 10 * 60_000L
        const val LAUNCH_HEALTH_TIMEOUT_MS = 45_000L
        const val WAKELOCK_SEGMENT_TIMEOUT_MS = 60 * 60_000L // 1h 分段超时滚动续期
        const val WAKELOCK_RENEW_INTERVAL_MS = 30 * 60_000L // 每 30min 检查续期
        const val POWER_REPORT_INTERVAL_MS = 60_000L

        @JvmStatic
        @JvmOverloads
        fun start(
            context: Context,
            dataDir: String = DEFAULT_DATA_DIR,
            autoStartTermux: Boolean = true,
            projectDir: String = DEFAULT_PROJECT_DIR
        ) {
            val i = Intent(context, PigKeepAliveService::class.java).apply {
                putExtra(EXTRA_PROJECT_DIR, projectDir)
                putExtra(EXTRA_DATA_DIR, dataDir)
                putExtra(EXTRA_AUTO_START_TERMUX, autoStartTermux)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(i)
            else context.startService(i)
        }
    }

    private val destroyed = AtomicBoolean(false)
    private val healthCycleInFlight = AtomicBoolean(false)
    private val launchInFlight = AtomicBoolean(false)

    private var workerThread: HandlerThread? = null
    private var workerHandler: Handler? = null
    private var workerExecutor: ExecutorService? = null

    private var wakeLock: PowerManager.WakeLock? = null

    // 后端运行状态：仅健康探测确认后才为 true，绝不盲目永久置位。
    @Volatile private var termuxBackendHealthy = false
    @Volatile private var consecutiveHealthFailures = FAILURE_THRESHOLD
    @Volatile private var restartAttempt = 0
    @Volatile private var nextRestartAllowedAtMs = 0L
    @Volatile private var lastKnownNodeId: String? = null

    @Volatile private var currentProjectDir = DEFAULT_PROJECT_DIR
    @Volatile private var currentDataDir = DEFAULT_DATA_DIR
    @Volatile private var currentPort = DEFAULT_PORT
    @Volatile private var currentAutoStartTermux = true

    private var sherpaAsrBridge: SherpaAsrBridge? = null
    private var loopbackAsrHttpServer: LoopbackAsrHttpServer? = null
    private var powerTelemetryBridge: PowerTelemetryBridge? = null

    private val healthMonitorRunnable = object : Runnable {
        override fun run() {
            if (destroyed.get()) return
            if (healthCycleInFlight.compareAndSet(false, true)) {
                val submitted = runOnWorker {
                    try {
                        performHealthCheckCycle()
                    } finally {
                        healthCycleInFlight.set(false)
                    }
                }
                if (!submitted) healthCycleInFlight.set(false)
            }
            if (!destroyed.get()) workerHandler?.postDelayed(this, HEALTH_CHECK_INTERVAL_MS)
        }
    }

    private val wakeLockRenewRunnable = object : Runnable {
        override fun run() {
            if (destroyed.get()) return
            acquireOrRenewWakeLock()
            if (!destroyed.get()) workerHandler?.postDelayed(this, WAKELOCK_RENEW_INTERVAL_MS)
        }
    }

    private val powerReportRunnable = object : Runnable {
        override fun run() {
            if (destroyed.get()) return
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val url = prefs.getString("power_report_url", "")?.trim() ?: ""
            if (url.isNotBlank()) {
                val bridge = powerTelemetryBridge
                if (bridge != null) {
                    val token = prefs.getString("power_bearer_token", "")?.trim() ?: ""
                    val nodeId = lastKnownNodeId ?: prefs.getString("node_id", null) ?: "android-local"
                    bridge.reportAsync(url, nodeId, token)
                }
            }
            if (!destroyed.get()) workerHandler?.postDelayed(this, POWER_REPORT_INTERVAL_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        destroyed.set(false)
        val ht = HandlerThread("pig-keepalive-handler").also { it.start() }
        workerThread = ht
        workerHandler = Handler(ht.looper)
        workerExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "pig-keepalive-worker") }
        powerTelemetryBridge = PowerTelemetryBridge(this)

        startForeground(NOTIFICATION_ID, buildNotification("PIG Grid 保活运行中，正在探测 Termux 后端…"))
        acquireOrRenewWakeLock()
        workerHandler?.postDelayed(wakeLockRenewRunnable, WAKELOCK_RENEW_INTERVAL_MS)
        workerHandler?.post(powerReportRunnable)

        // 在后台线程初始化 ASR 桥（模型加载可能耗时，避免阻塞主线程）
        runOnWorker { startLocalAsrStack() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // START_STICKY 被系统重启（intent 可能为 null）时也恢复/继续监控循环与配置。
        applyConfigFromIntent(intent)
        ensureMonitoringLoop()
        return START_STICKY
    }

    override fun onDestroy() {
        destroyed.set(true)
        try { workerHandler?.removeCallbacksAndMessages(null) } catch (_: Exception) {}
        try { loopbackAsrHttpServer?.stop() } catch (_: Exception) {}
        loopbackAsrHttpServer = null
        try { sherpaAsrBridge?.close() } catch (_: Exception) {}
        sherpaAsrBridge = null
        powerTelemetryBridge = null
        try { workerExecutor?.shutdownNow() } catch (_: Exception) {}
        workerExecutor = null
        try { workerThread?.quitSafely() } catch (_: Exception) {}
        workerThread = null
        workerHandler = null
        releaseWakeLock()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // START_STICKY lets Android recreate the shell after task swipe if system policy permits
        super.onTaskRemoved(rootIntent)
    }

    private fun prefs() = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun applyConfigFromIntent(intent: Intent?) {
        val prefs = prefs()
        val editor = prefs.edit()
        val project = intent?.getStringExtra(EXTRA_PROJECT_DIR)?.takeIf { it.isNotBlank() }
            ?: prefs.getString("termux_project_dir", DEFAULT_PROJECT_DIR) ?: DEFAULT_PROJECT_DIR
        val data = intent?.getStringExtra(EXTRA_DATA_DIR)?.takeIf { it.isNotBlank() }
            ?: prefs.getString("termux_data_dir", DEFAULT_DATA_DIR) ?: DEFAULT_DATA_DIR
        val port = intent?.getIntExtra(EXTRA_PORT, -1)?.takeIf { it in 1..65535 }
            ?: prefs.getInt("runtime_port", DEFAULT_PORT)
        val autoStart = if (intent?.hasExtra(EXTRA_AUTO_START_TERMUX) == true) {
            intent.getBooleanExtra(EXTRA_AUTO_START_TERMUX, true)
        } else {
            prefs.getBoolean("auto_start_termux", true)
        }
        currentProjectDir = project
        currentDataDir = data
        currentPort = port
        currentAutoStartTermux = autoStart
        editor.putString("termux_project_dir", project)
            .putString("termux_data_dir", data)
            .putInt("runtime_port", port)
            .putBoolean("auto_start_termux", autoStart)
        intent?.getStringExtra(EXTRA_ASR_MODEL_DIR)?.takeIf { it.isNotBlank() }?.let { editor.putString("asr_model_dir", it) }
        intent?.getStringExtra(EXTRA_ASR_AUTH_TOKEN)?.takeIf { it.isNotBlank() }?.let { editor.putString("asr_auth_token", it) }
        intent?.getStringExtra(EXTRA_POWER_REPORT_URL)?.let { editor.putString("power_report_url", it.trim()) }
        intent?.getStringExtra(EXTRA_POWER_BEARER_TOKEN)?.let { editor.putString("power_bearer_token", it.trim()) }
        editor.apply()
    }

    private fun ensureMonitoringLoop() {
        val handler = workerHandler ?: return
        handler.removeCallbacks(healthMonitorRunnable)
        // 立即跑一次健康探测：若后端未起来且允许拉起，马上进入带退避的拉起流程。
        handler.post(healthMonitorRunnable)
    }

    private fun runOnWorker(block: () -> Unit): Boolean {
        val executor = workerExecutor ?: return false
        if (destroyed.get()) return false
        return try {
            executor.execute(block)
            true
        } catch (_: RejectedExecutionException) {
            false
        }
    }

    private fun performHealthCheckCycle() {
        if (destroyed.get()) return
        val health = TermuxCommandBridge.probeBackendHealth(currentPort)
        val prefs = prefs()
        if (health.ok) {
            val wasHealthy = termuxBackendHealthy
            termuxBackendHealthy = true
            consecutiveHealthFailures = 0
            restartAttempt = 0
            nextRestartAllowedAtMs = 0L
            if (health.nodeId != null) {
                lastKnownNodeId = health.nodeId
                prefs.edit().putString("last_health_node_id", health.nodeId).apply()
            }
            if (!wasHealthy) updateNotification("PIG Grid 后端运行中 (127.0.0.1:$currentPort)")
            Log.d(TAG, "Health probe ok on port $currentPort, nodeId=${health.nodeId}")
            return
        }

        termuxBackendHealthy = false
        consecutiveHealthFailures += 1
        if (!currentAutoStartTermux) return
        if (consecutiveHealthFailures < FAILURE_THRESHOLD && nextRestartAllowedAtMs == 0L) return

        val now = System.currentTimeMillis()
        if (nextRestartAllowedAtMs > 0L && now < nextRestartAllowedAtMs) {
            Log.d(TAG, "Restart backoff active for another ${(nextRestartAllowedAtMs - now) / 1000}s")
            return
        }
        triggerTermuxRelaunch()
    }

    /** 在 workerExecutor 单线程内执行：先退避等待（可被 onDestroy 中断），再 RUN_COMMAND 拉起并做健康确认。 */
    private fun triggerTermuxRelaunch() {
        if (!launchInFlight.compareAndSet(false, true)) return
        try {
            // 首次拉起（restartAttempt==0）零延迟；后续失败按 30s -> 60s -> 120s ... 指数退避（上限 10min）。
            val delayMs = if (restartAttempt == 0) 0L
                else minOf(MAX_RESTART_BACKOFF_MS, BASE_RESTART_DELAY_MS * (1L shl (restartAttempt - 1).coerceIn(0, 5)))
            restartAttempt += 1
            if (delayMs > 0L) {
                try {
                    Thread.sleep(delayMs)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return
                }
            }
            if (destroyed.get() || !currentAutoStartTermux) return
            updateNotification("PIG Grid 正在拉起 Termux 后端并等待健康确认…")
            val result = TermuxCommandBridge.launchAndVerify(
                context = this,
                projectDir = currentProjectDir,
                dataDir = currentDataDir,
                port = currentPort,
                timeoutMs = LAUNCH_HEALTH_TIMEOUT_MS
            )
            if (destroyed.get()) return
            if (result.healthy) {
                termuxBackendHealthy = true
                consecutiveHealthFailures = 0
                restartAttempt = 0
                nextRestartAllowedAtMs = 0L
                if (result.nodeId != null) {
                    lastKnownNodeId = result.nodeId
                    prefs().edit().putString("last_health_node_id", result.nodeId).apply()
                }
                updateNotification("PIG Grid 后端运行中 (127.0.0.1:$currentPort)")
                Log.i(TAG, "Termux backend confirmed healthy: ${result.detail}")
            } else {
                // 失败：保持 termuxBackendHealthy=false，在下次退避窗口到期后自动重试。
                termuxBackendHealthy = false
                consecutiveHealthFailures = FAILURE_THRESHOLD
                val nextDelay = minOf(MAX_RESTART_BACKOFF_MS, BASE_RESTART_DELAY_MS * (1L shl (restartAttempt - 1).coerceIn(0, 5)))
                nextRestartAllowedAtMs = System.currentTimeMillis() + nextDelay
                updateNotification("PIG Grid 后端未就绪，将按退避策略重试拉起")
                Log.w(TAG, "Termux backend launch/verify failed (next retry in ${nextDelay / 1000}s): ${result.detail}")
            }
        } finally {
            launchInFlight.set(false)
        }
    }

    private fun resolveAsrAuthToken(): String {
        val existing = prefs().getString("asr_auth_token", "")?.trim() ?: ""
        if (existing.isNotBlank()) return existing
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        val generated = bytes.joinToString("") { "%02x".format(it) }
        prefs().edit().putString("asr_auth_token", generated).apply()
        return generated
    }

    private fun startLocalAsrStack() {
        if (destroyed.get()) return
        try {
            val prefs = prefs()
            val modelDir = prefs.getString("asr_model_dir", null)?.takeIf { it.isNotBlank() }
                ?: File(filesDir, "models/${SherpaAsrBridge.MODEL_KEY}").absolutePath
            val bridge = SherpaAsrBridge.create(modelDir, numThreads = 2)
            sherpaAsrBridge = bridge
            if (destroyed.get()) {
                bridge.close()
                return
            }
            val token = resolveAsrAuthToken()
            val server = LoopbackAsrHttpServer(bridge, token, DEFAULT_ASR_PORT)
            server.start()
            loopbackAsrHttpServer = server
            Log.i(TAG, "Loopback ASR HTTP server listening on 127.0.0.1:$DEFAULT_ASR_PORT (modelReady=${bridge.isReady})")
        } catch (t: Throwable) {
            // 官方 AAR/.so 未打包或模型未导入时：诚实记录原因，不启动伪造可用的 ASR HTTP 服务。
            Log.w(TAG, "Local ASR bridge unavailable (asrModel not started): ${t.message ?: SherpaAsrBridge.lastInitError}")
            try { loopbackAsrHttpServer?.stop() } catch (_: Exception) {}
            loopbackAsrHttpServer = null
            try { sherpaAsrBridge?.close() } catch (_: Exception) {}
            sherpaAsrBridge = null
        }
    }

    private fun acquireOrRenewWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            val existing = wakeLock
            if (existing != null && existing.isHeld) {
                // 非引用计数锁重设 1h 超时滚动续期
                existing.acquire(WAKELOCK_SEGMENT_TIMEOUT_MS)
            } else {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKELOCK_TAG).apply {
                    setReferenceCounted(false)
                    acquire(WAKELOCK_SEGMENT_TIMEOUT_MS)
                }
            }
        } catch (t: RuntimeException) {
            Log.w(TAG, "WakeLock acquire/renew failed: ${t.message}")
        }
    }

    private fun releaseWakeLock() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: RuntimeException) {}
        wakeLock = null
    }

    private fun updateNotification(text: String) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIFICATION_ID, buildNotification(text))
        } catch (_: RuntimeException) {}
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
