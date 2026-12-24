#!/data/data/com.termux/files/usr/bin/bash
# PIG Termux 环境初始化脚本（ADR-0010 / ADR-0043：Node>=24 + node:sqlite + FTS5）
# 用法：bash setup-termux.sh [PIG仓库目录，默认 $HOME/pig]
set -euo pipefail

PIG_DIR="${1:-$HOME/pig}"
echo "[PIG-Termux] 更新基础包索引并安装 Node.js / git ..."
pkg update -y
pkg install -y nodejs git

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "[PIG-Termux] 错误：当前 Node 版本 $(node -v) < 24（需要内置 node:sqlite FTS5）。" >&2
  exit 1
fi

# 验证 node:sqlite 与 FTS5 在 Termux bionic 构建中可用
node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec('CREATE VIRTUAL TABLE t USING fts5(c)');
db.close();
console.log('[PIG-Termux] node:sqlite + FTS5 自检通过');
"

# 安装 pnpm（优先 corepack，失败则用 npm 全局）
if command -v corepack >/dev/null 2>&1; then
  corepack enable || true
fi
if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g pnpm@12.30.1 || npm install --prefix "$HOME/.local" pnpm@12.30.1
fi
export PATH="$HOME/.local/bin:$PATH"

cd "$PIG_DIR"
echo "[PIG-Termux] 安装核心纯 JS/WASM 依赖（不拉取任何原生 C++ 模型库）..."
pnpm install

echo "[PIG-Termux] 编译核心包..."
pnpm -r --sort build

echo "[PIG-Termux] 初始化数据目录..."
node apps/cli/dist/cli.js init --dir "$HOME/pig-data"
echo "[PIG-Termux] 完成！启动命令：bash $PIG_DIR/scripts/termux/start-termux.sh"
