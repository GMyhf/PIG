package ai.pig.mobile

import android.content.Context
import android.content.Intent
import java.io.File

/**
 * TermuxCommandBridge — 使用 Termux 官方公开的 RUN_COMMAND 插件机制拉起后台命令。
 * 安全原则：参数通过 String[] 结构化传递，不拼接未经转义的单条 shell 字符串。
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

    fun buildStartPigIntent(termuxHomeDir: String, dataDir: String, scriptArgs: Array<String> = emptyArray()): Intent {
        val bashArgs = arrayOf(
            "-lc",
            buildBashLaunchCommand(dataDir, scriptArgs)
        )
        return Intent(ACTION_RUN_COMMAND).apply {
            setPackage(PACKAGE_TERMUX)
            putExtra(EXTRA_COMMAND_PATH, DEFAULT_BASH)
            putExtra(EXTRA_ARGUMENTS, bashArgs)
            putExtra(EXTRA_BACKGROUND, true)
            putExtra(EXTRA_WORKDIR, termuxHomeDir)
            putExtra(EXTRA_COMMAND_LABEL, "pig-termux-node")
        }
    }

    fun buildStopPigIntent(termuxHomeDir: String, dataDir: String): Intent {
        val pidFile = shSingleQuote(File(dataDir, "node.pid").absolutePath)
        val command = "if [ -f $pidFile ]; then kill \$(cat $pidFile) 2>/dev/null || true; rm -f $pidFile; fi"
        return Intent(ACTION_RUN_COMMAND).apply {
            setPackage(PACKAGE_TERMUX)
            putExtra(EXTRA_COMMAND_PATH, DEFAULT_BASH)
            putExtra(EXTRA_ARGUMENTS, arrayOf("-lc", command))
            putExtra(EXTRA_BACKGROUND, true)
            putExtra(EXTRA_WORKDIR, termuxHomeDir)
            putExtra(EXTRA_COMMAND_LABEL, "pig-termux-stop")
        }
    }

    fun launch(context: Context, intent: Intent): Boolean {
        return try {
            context.sendBroadcast(intent)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    /** Minimal safe shell single-quote escaping (never interpolates raw unescaped input). */
    internal fun shSingleQuote(raw: String): String {
        return "'" + raw.replace("'", "'\"'\"'") + "'"
    }

    private fun buildBashLaunchCommand(dataDir: String, scriptArgs: Array<String>): String {
        val dirQ = shSingleQuote(dataDir)
        val argsQ = scriptArgs.joinToString(" ") { shSingleQuote(it) }
        return "export PATH=\$HOME/.local/bin:\$PREFIX/bin:\$PATH; cd $dirQ && nohup node apps/cli/dist/cli.js start --dir $dirQ $argsQ > pig-node.log 2>&1 & echo \$! > node.pid"
    }
}
