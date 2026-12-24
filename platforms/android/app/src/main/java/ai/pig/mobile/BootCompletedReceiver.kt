package ai.pig.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * BootCompletedReceiver — 系统开机完成后拉起 PIG 原生保活壳（ADR-0010 保活路线）。
 */
class BootCompletedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val dataDir = context.getSharedPreferences("pig_shell", Context.MODE_PRIVATE)
            .getString("termux_data_dir", "/data/data/com.termux/files/home/pig") ?: "/data/data/com.termux/files/home/pig"
        PigKeepAliveService.start(context, dataDir, autoStartTermux = true)
    }
}
