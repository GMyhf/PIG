package ai.pig.mobile

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * TermuxCommandBridge — 使用 Termux 官方公开的 RUN_COMMAND 插件机制拉起后台命令。
 *
 * 安全与架构说明（P1-AND-1 / ADR-0010）：
 * - 原生壳（ai.pig.mobile）与 Termux（com.termux）是**两个不同 Linux UID**。
 *   跨 UID 无法拿到 Termux 内子进程的 Java Process 句柄，也不存在直接 stdio/UDS 句柄继承。
 *   因此桥接层采用：
 *     1) Termux RUN_COMMAND Intent 结构化 String[] argv 传递；
 *     2) `bash -lc <固定脚本> pig-launch <arg1> <arg2> ...` 位置参数传递，
 *        脚本内只通过 "$1"/"$2"/"$@" 引用，绝不把路径/参数拼接进脚本字符串；
 *     3) 拉起后必须轮询 `http://127.0.0.1:<port>/health`（校验 HTTP 200 且 JSON `ok:true`，
 *        记录返回的 `nodeId`），确认后端真实就绪后才算 running；超时返回失败并允许后续重试。
 */
object TermuxCommandBridge {
    const val ACTION_RUN_COMMAND = "com.termux.app.RUN_COMMAND"
    const val PACKAGE_TERMUX = "com.termux"
    const val EXTRA_COMMAND_PATH = "com.termux.intent.extra.path"
    const val EXTRA_ARGUMENTS = "com.termux.intent.extra.arguments"
    const val EXTRA_BACKGROUND = "com.termux.intent.extra.background"
    const val EXTRA_WORKDIR = "com.termux.intent.extra.workdir"
    const val EXTRA_COMMAND_LABEL = "com.termux.intent.extra.command.label"

    private const val DEFAULT_BASH = "/data/data/com.termux/files/usr/bin/bash"

    /** 与 scripts/termux/setup-termux.sh 对齐：Termux 用户 home。 */
    const val DEFAULT_TERMUX_HOME = "/data/data/com.termux/files/home"
    /** setup-termux.sh 默认 PIG_DIR="$HOME/pig"（仓库/CLI 根目录）。 */
    const val DEFAULT_PROJECT_DIR = "$DEFAULT_TERMUX_HOME/pig"
    /** setup-termux.sh 默认 init --dir "$HOME/pig-data"（--data-dir 数据目录）。 */
    const val DEFAULT_DATA_DIR = "$DEFAULT_TERMUX_HOME/pig-data"
    const val DEFAULT_PORT = 17890
    const val DEFAULT_HEALTH_TIMEOUT_MS = 45_000L
    const val DEFAULT_HEALTH_POLL_INTERVAL_MS = 1_500L

    data class BackendHealth(
        val ok: Boolean,
        val nodeId: String?,
        val detail: String
    )

    data class LaunchResult(
        val healthy: Boolean,
        val nodeId: String?,
        val detail: String
    )

    /**
     * 固定启动脚本（常量，不含任何外部输入字符串拼接）。
     * 位置参数约定：$0 = "pig-launch"，$1 = projectDir，$2 = dataDir，$3 = port，$@ = 额外 CLI 参数。
     */
    private val START_SCRIPT: String = buildString {
        appendLine("set -u")
        appendLine("export PATH=\"\$HOME/.local/bin:\$PREFIX/bin:\$PATH\"")
        appendLine("project_dir=\"\$1\"")
        appendLine("data_dir=\"\$2\"")
        appendLine("port=\"\$3\"")
        appendLine("shift 3")
        appendLine("err_log=\"\$data_dir/pig-launch.log\"")
        appendLine("mkdir -p \"\$data_dir\" || { echo 'pig-launch: cannot create data_dir' >&2; exit 3; }")
        appendLine("cli=\"\"")
        appendLine("if [ -f \"\$project_dir/apps/cli/dist/cli.js\" ]; then cli=\"\$project_dir/apps/cli/dist/cli.js\"")
        appendLine("elif [ -f \"\$project_dir/cli.mjs\" ]; then cli=\"\$project_dir/cli.mjs\"")
        appendLine("elif [ -f \"\$project_dir/apps/cli/dist/cli.mjs\" ]; then cli=\"\$project_dir/apps/cli/dist/cli.mjs\"")
        appendLine("else echo \"[pig-launch] ERROR: CLI entry not found under project_dir (expected apps/cli/dist/cli.js or cli.mjs)\" >> \"\$err_log\" 2>&1; exit 2; fi")
        appendLine("cd \"\$project_dir\" || { echo '[pig-launch] ERROR: cannot cd to project_dir' >> \"\$err_log\" 2>&1; exit 4; }")
        appendLine("nohup node \"\$cli\" start --dir \"\$data_dir\" --port \"\$port\" \"\$@\" >> \"\$data_dir/pig-node.log\" 2>&1 &")
        appendLine("echo \$! > \"\$data_dir/node.pid\"")
        appendLine("exit 0")
    }

    /**
     * 固定停止脚本：通过位置参数 $1 传 dataDir，不在脚本字符串里拼路径。
     */
    private val STOP_SCRIPT: String = buildString {
        appendLine("data_dir=\"\$1\"")
        appendLine("pid_file=\"\$data_dir/node.pid\"")
        appendLine("if [ -f \"\$pid_file\" ]; then kill \"\$(cat \"\$pid_file\")\" 2>/dev/null || true; rm -f \"\$pid_file\"; fi")
        appendLine("exit 0")
    }

    /**
     * @param projectDir Termux 内仓库/CLI 根目录（含 apps/cli/dist/cli.js 或 cli.mjs）
     * @param dataDir    Termux 内 --dir/--data-dir 数据目录（与 setup-termux.sh 的 $HOME/pig-data 对齐）
     */
    @JvmOverloads
    fun buildStartPigIntent(
        projectDir: String = DEFAULT_PROJECT_DIR,
        dataDir: String = DEFAULT_DATA_DIR,
        port: Int = DEFAULT_PORT,
        scriptArgs: Array<String> = emptyArray()
    ): Intent {
        // bash -lc <script> <argv0> <arg1> ...：Termux 直接 execve(bash, argv)，bash 将第 3 个元素作为脚本正文、
        // 后续元素依次作为 $0/$1/...，不经过二次 shell 展开。所有可变值只出现在 argv 元素中。
        val bashArgs = arrayOf("-lc", START_SCRIPT, "pig-launch", projectDir, dataDir, port.toString()) + scriptArgs
        return Intent(ACTION_RUN_COMMAND).apply {
            setPackage(PACKAGE_TERMUX)
            putExtra(EXTRA_COMMAND_PATH, DEFAULT_BASH)
            putExtra(EXTRA_ARGUMENTS, bashArgs)
            putExtra(EXTRA_BACKGROUND, true)
            putExtra(EXTRA_WORKDIR, DEFAULT_TERMUX_HOME)
            putExtra(EXTRA_COMMAND_LABEL, "pig-termux-node")
        }
    }

    fun buildStopPigIntent(dataDir: String = DEFAULT_DATA_DIR): Intent {
        val bashArgs = arrayOf("-lc", STOP_SCRIPT, "pig-stop", dataDir)
        return Intent(ACTION_RUN_COMMAND).apply {
            setPackage(PACKAGE_TERMUX)
            putExtra(EXTRA_COMMAND_PATH, DEFAULT_BASH)
            putExtra(EXTRA_ARGUMENTS, bashArgs)
            putExtra(EXTRA_BACKGROUND, true)
            putExtra(EXTRA_WORKDIR, DEFAULT_TERMUX_HOME)
            putExtra(EXTRA_COMMAND_LABEL, "pig-termux-stop")
        }
    }

    /**
     * 仅发送 Termux RUN_COMMAND 广播（不阻塞、不代表后端已启动成功）。
     * 若需确认后端真实就绪，请调用 [launchAndVerify]。
     */
    fun sendRunCommand(context: Context, intent: Intent): Boolean {
        return try {
            context.sendBroadcast(intent)
            true
        } catch (_: SecurityException) {
            false
        } catch (_: RuntimeException) {
            false
        }
    }

    /**
     * 同步阻塞接口：发送 RUN_COMMAND 后按固定间隔轮询 `http://127.0.0.1:<port>/health`，
     * 只有收到 HTTP 200 且 JSON `ok:true` 才返回 healthy=true。必须在后台线程调用。
     */
    @JvmOverloads
    fun launchAndVerify(
        context: Context,
        projectDir: String = DEFAULT_PROJECT_DIR,
        dataDir: String = DEFAULT_DATA_DIR,
        port: Int = DEFAULT_PORT,
        timeoutMs: Long = DEFAULT_HEALTH_TIMEOUT_MS,
        scriptArgs: Array<String> = emptyArray()
    ): LaunchResult {
        val intent = buildStartPigIntent(projectDir, dataDir, port, scriptArgs)
        val sent = try {
            context.sendBroadcast(intent)
            true
        } catch (se: SecurityException) {
            return LaunchResult(false, null, "Termux RUN_COMMAND permission denied (allow-external-apps / com.termux.permission.RUN_COMMAND): ${se.message}")
        } catch (e: RuntimeException) {
            return LaunchResult(false, null, "Failed to send Termux RUN_COMMAND broadcast: ${e.message}")
        }
        if (!sent) return LaunchResult(false, null, "Termux RUN_COMMAND broadcast not dispatched")

        val health = waitForHealthyBackend(port, timeoutMs, DEFAULT_HEALTH_POLL_INTERVAL_MS)
        return if (health.ok) {
            LaunchResult(true, health.nodeId, "Backend /health ok on 127.0.0.1:$port${if (health.nodeId != null) " nodeId=${health.nodeId}" else ""}")
        } else {
            // shSingleQuote 仅用于给用户展示的排查命令做单引号转义，不进入执行脚本拼接。
            val tailCmd = "tail -n 50 -- " + shSingleQuote("$dataDir/pig-launch.log") + " " + shSingleQuote("$dataDir/pig-node.log")
            LaunchResult(
                false,
                null,
                "Backend /health not ready within ${timeoutMs}ms after RUN_COMMAND. " +
                    "CLI entry missing or process exited early; inspect logs via: $tailCmd"
            )
        }
    }

    /**
     * 单次探测后端 HTTP 健康状态：不仅看 TCP/HTTP 200，还校验返回 JSON 含 ok:true；有 nodeId 则一并返回。
     */
    fun probeBackendHealth(port: Int = DEFAULT_PORT, timeoutMs: Int = 2_500): BackendHealth {
        val conn = try {
            URL("http://127.0.0.1:$port/health").openConnection() as HttpURLConnection
        } catch (e: Exception) {
            return BackendHealth(false, null, "open connection failed: ${e.message}")
        }
        return try {
            conn.requestMethod = "GET"
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.useCaches = false
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            if (code != 200) {
                BackendHealth(false, null, "HTTP $code from /health")
            } else {
                val json = runCatching { JSONObject(text) }.getOrNull()
                    ?: return BackendHealth(false, null, "/health body is not JSON")
                val okFlag = json.optBoolean("ok", false)
                val nodeId = if (json.has("nodeId") && !json.isNull("nodeId")) json.optString("nodeId").takeIf { it.isNotBlank() } else null
                BackendHealth(okFlag, nodeId, if (okFlag) "ok" else "JSON ok!=true")
            }
        } catch (e: Exception) {
            BackendHealth(false, null, "probe error: ${e.message ?: e.javaClass.simpleName}")
        } finally {
            conn.disconnect()
        }
    }

    fun waitForHealthyBackend(
        port: Int,
        timeoutMs: Long = DEFAULT_HEALTH_TIMEOUT_MS,
        intervalMs: Long = DEFAULT_HEALTH_POLL_INTERVAL_MS
    ): BackendHealth {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        var last = BackendHealth(false, null, "not probed yet")
        while (SystemClock.elapsedRealtime() < deadline) {
            last = probeBackendHealth(port)
            if (last.ok) return last
            val remaining = deadline - SystemClock.elapsedRealtime()
            if (remaining <= 0) break
            try {
                Thread.sleep(minOf(intervalMs, remaining))
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return BackendHealth(false, null, "interrupted while waiting for backend health")
            }
        }
        return last
    }

    /** Minimal safe shell single-quote escaping for single-value strings: `'` -> `'\''`. */
    internal fun shSingleQuote(raw: String): String {
        return "'" + raw.replace("'", "'\\''") + "'"
    }
}
