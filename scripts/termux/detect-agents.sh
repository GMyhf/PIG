#!/data/data/com.termux/files/usr/bin/bash
# PIG Termux 本地智能体只读探测脚本（不安装任何包、不启动 Agent 会话、不修改任何文件）
# 用法：bash detect-agents.sh
set -uo pipefail

PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
HOME_DIR="${HOME:-/data/data/com.termux/files/home}"

json_escape() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))'
}

probe_cmd() {
  local name="$1"
  local bin_path
  bin_path="$(command -v "$name" 2>/dev/null || true)"
  if [ -z "$bin_path" ]; then
    printf '{"installed":false,"path":null,"version":null,"note":null}'
    return
  fi
  local ver
  ver="$(timeout 8 "$name" --version 2>/dev/null | head -n 1 | tr -d '\r\n' || true)"
  local note=""
  if [ "$name" = "dsh" ]; then
    if head -n 60 "$bin_path" 2>/dev/null | grep -q "dsh-bridge-stub\|bridge-stub.mjs"; then
      note="bridge_stub_not_real_dsh_cli"
    fi
  fi
  local ver_json note_json
  ver_json="$(printf '%s' "$ver" | json_escape)"
  note_json="$(printf '%s' "$note" | json_escape)"
  printf '{"installed":true,"path":%s,"version":%s,"note":%s}' "$(printf '%s' "$bin_path" | json_escape)" "$ver_json" "$note_json"
}

has_exec() { [ -x "$1" ] && echo true || echo false; }

ACPCAP_JSON="{}"
if command -v node >/dev/null 2>&1; then
  ACPCAP_JSON="$(node -e '
    const fs = require("fs");
    const path = require("path");
    const prefix = process.env.PREFIX || "/data/data/com.termux/files/usr";
    const home = process.env.HOME || "/data/data/com.termux/files/home";
    function exists(p){ try { return fs.existsSync(p); } catch { return false; } }
    const profilesDir = path.join(home, ".dsh", "profiles");
    const acpProfilePkg = path.join(profilesDir, "acp", "package.json");
    let dshAcpAppDeclared = false;
    try { if (exists(acpProfilePkg)) dshAcpAppDeclared = JSON.parse(fs.readFileSync(acpProfilePkg,"utf8"))?.dsh?.profile?.bundles?.includes("@deepseek-ai/dsh-acp-app") === true; } catch {}
    const out = {
      nodeVersion: process.version,
      hasTermuxBash: exists(path.join(prefix, "bin", "bash")),
      dshProfileAcpDeclared: dshAcpAppDeclared,
      dshProfileAcpDirExists: exists(path.join(profilesDir, "acp")),
    };
    process.stdout.write(JSON.stringify(out));
  ' 2>/dev/null || echo '{}')"
fi

PKGS_JSON="$(dpkg -l 2>/dev/null | awk '/^ii/ && $2 ~ /^(opencode|codex|bun|nodejs|ripgrep|claude-code|gemini-cli)$/ {printf "\"%s\": \"%s\",", $2, $3}' | sed 's/,$//')"

cat <<EOF
{
  "checkedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "platform": "android-termux",
  "prefix": "$(printf '%s' "$PREFIX_DIR")",
  "nodeVersion": "$(node -v 2>/dev/null || echo '')",
  "commands": {
    "dsh": $(probe_cmd dsh),
    "opencode": $(probe_cmd opencode),
    "codex": $(probe_cmd codex),
    "kimi": $(probe_cmd kimi),
    "claude": $(probe_cmd claude),
    "gemini": $(probe_cmd gemini),
    "qwen": $(probe_cmd qwen)
  },
  "dshAcpStatus": $ACPCAP_JSON,
  "dpkgPackages": { ${PKGS_JSON} },
  "termuxOfficialRepoCandidates": [
    { "package": "opencode", "installCmd": "pkg install opencode", "agentCmd": "opencode acp", "note": "Termux 官方主源原生编程智能体（aarch64 deb，内置 opencode acp）" },
    { "package": "codex", "installCmd": "pkg install codex", "agentCmd": "codex exec", "note": "Termux 官方主源原生 Codex 编程智能体（支持 codex exec 非交互执行）" }
  ]
}
EOF
