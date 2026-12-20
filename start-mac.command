#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

pause_and_exit() {
  local code="${1:-1}"
  read -r -p "按回车键退出..." || true
  exit "$code"
}

# Extend PATH for Homebrew / local Node / nvm installations when launched from Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

# Check local Node installs and PATH for a compatible runtime.
NODE_BIN=""
CANDIDATE_NODES=()
while IFS= read -r dir; do
  if [ -n "$dir" ] && [ -x "$dir/node" ]; then
    CANDIDATE_NODES+=("$dir/node")
  fi
done < <(
  {
    for d in "$HOME"/.local/opt/node*/bin "$HOME"/.nvm/versions/node/*/bin; do
      if [ -d "$d" ]; then
        printf '%s\n' "$d"
      fi
    done
  } | /usr/bin/sort -Vr
)
for fallback in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node"; do
  if [ -x "$fallback" ]; then
    CANDIDATE_NODES+=("$fallback")
  fi
done
if command -v node >/dev/null 2>&1; then
  CANDIDATE_NODES+=("$(command -v node)")
fi

# Finder uses the system Bash, where an empty array is unset under set -u.
if [ -n "${CANDIDATE_NODES[0]:-}" ]; then
  for candidate in "${CANDIDATE_NODES[@]}"; do
    if "$candidate" scripts/check-runtime.mjs >/dev/null 2>&1; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  if [ -n "${CANDIDATE_NODES[0]:-}" ]; then
    "${CANDIDATE_NODES[0]}" scripts/check-runtime.mjs || true
  else
    echo "未找到 Node.js，请先安装 Node.js 22.16+（22.x）或 24+。"
  fi
  pause_and_exit 1
fi

export PATH="$(dirname "$NODE_BIN"):$PATH"

if [ ! -d "$ROOT_DIR/server/node_modules" ] || [ ! -d "$ROOT_DIR/web/node_modules" ]; then
  echo "首次运行，正在安装依赖..."
  npm run install:all || pause_and_exit 1
fi

"$NODE_BIN" scripts/build.mjs --if-needed || pause_and_exit 1

exec "$NODE_BIN" "$ROOT_DIR/scripts/start.mjs" --open-on-ready "$@"
