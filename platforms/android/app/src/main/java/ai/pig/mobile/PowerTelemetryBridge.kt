package ai.pig.mobile

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * PowerTelemetryBridge — 采集 Android 电池与热状态信息并上报给 PIG EnergyCore。
 * 输出符合 PowerSnapshot 契约（无电池时不伪造 100%，充电倒扣按耗电处理）。
 */
class PowerTelemetryBridge(private val context: Context) {

    fun collectSnapshotJson(nodeId: String, nowIso: String, expiresIso: String): String {
        val filter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
        val sticky = context.registerReceiver(null, filter)
        val level = sticky?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = sticky?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val plugged = sticky?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val status = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN)
            ?: BatteryManager.BATTERY_STATUS_UNKNOWN

        val hasBattery = level >= 0 && scale > 0
        val soc = if (hasBattery) ((level.toFloat() / scale.toFloat()) * 100f).toInt() else null
        val isCharging = plugged != 0 || status == BatteryManager.BATTERY_STATUS_CHARGING
        val chargingState = when (status) {
            BatteryManager.BATTERY_STATUS_CHARGING -> "charging"
            BatteryManager.BATTERY_STATUS_FULL -> "full"
            BatteryManager.BATTERY_STATUS_DISCHARGING -> "discharging"
            else -> if (plugged != 0) "not_charging" else "unknown"
        }
        val powerSource = when (plugged) {
            BatteryManager.BATTERY_PLUGGED_AC -> "ac"
            BatteryManager.BATTERY_PLUGGED_USB -> "usb"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
            else -> if (hasBattery) "battery" else "ac"
        }
        val capacityLevel = when {
            soc == null -> "unknown"
            soc <= 5 -> "critical"
            soc <= 20 -> "low"
            soc >= 95 -> "high"
            else -> "normal"
        }

        val socField = if (soc != null) "$soc" else "null"
        return """
            {
              "nodeId": "$nodeId",
              "collectedAt": "$nowIso",
              "expiresAt": "$expiresIso",
              "powerSource": "$powerSource",
              "chargingState": "$chargingState",
              "netDischarging": ${!isCharging},
              "batteryPercent": { "value": $socField, "meta": { "quality": "${if (hasBattery) "measured" else "unknown"}", "source": "android-battery-manager" } },
              "batterySaverOn": ${if (Build.VERSION.SDK_INT >= 21) isPowerSaveMode(context) else "null"},
              "capacityLevel": "$capacityLevel",
              "adapterOrInputQuality": "${if (isCharging) "adequate" else "unknown"}",
              "thermal": { "status": "unknown", "tempC": null, "quality": "unknown" },
              "health": { "cycleCount": null, "fullChargeDesignRatio": null },
              "systemLoad": { "cpuUtil": null, "gpuUtil": null, "memAvailableBytes": null }
            }
        """.trimIndent()
    }

    /**
     * 异步上报电源快照到 `<endpointUrl>/v1/energy/report`。
     * 安全边界：endpointUrl 为空时直接返回不上报；不硬编码任何 Bearer token，
     * 仅在调用方显式传入非空 bearerToken 时附带 Authorization 头。
     */
    @JvmOverloads
    fun reportAsync(
        endpointUrl: String,
        nodeId: String,
        bearerToken: String = "",
        onDone: (Boolean) -> Unit = {}
    ) {
        if (endpointUrl.isBlank()) {
            onDone(false)
            return
        }
        thread(name = "pig-power-report", isDaemon = true) {
            val ok = try {
                val nowMs = System.currentTimeMillis()
                val fmt = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
                fmt.timeZone = java.util.TimeZone.getTimeZone("UTC")
                val json = collectSnapshotJson(nodeId, fmt.format(nowMs), fmt.format(nowMs + 60_000))
                val base = if (endpointUrl.endsWith("/v1/energy/report")) endpointUrl.removeSuffix("/") else endpointUrl.trimEnd('/') + "/v1/energy/report"
                val conn = URL(base).openConnection() as HttpURLConnection
                try {
                    conn.requestMethod = "POST"
                    conn.connectTimeout = 4000
                    conn.readTimeout = 4000
                    conn.doOutput = true
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    if (bearerToken.isNotBlank()) {
                        conn.setRequestProperty("Authorization", "Bearer $bearerToken")
                    }
                    conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
                    conn.responseCode in 200..299
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) { false }
            onDone(ok)
        }
    }

    companion object {
        private fun isPowerSaveMode(context: Context): Boolean {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
            return pm?.isPowerSaveMode ?: false
        }
    }
}
