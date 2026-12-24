#!/data/data/com.termux/files/usr/bin/bash
# 在 Termux 中启动 PIG Runtime（可由 Android 原生壳 TermuxCommandBridge 后台调用）
set -euo pipefail
PIG_DIR="${PIG_DIR:-$HOME/pig}"
PIG_DATA_DIR="${PIG_DATA_DIR:-$HOME/pig-data}"
PORT="${PIG_PORT:-17890}"

cd "$PIG_DIR"
exec node apps/cli/dist/cli.js start --dir "$PIG_DATA_DIR" --port "$PORT"
