#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  for candidate in "$HOME"/.local/opt/node-*/bin /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$candidate/node" ]]; then
      export PATH="$candidate:$PATH"
      break
    fi
  done
fi
if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' 'Install Node.js, then open Start Bank Monitor again.'
  exit 1
fi
if [[ ! -d node_modules/electron ]]; then
  npm ci
fi
exec node tools/start-local.cjs
