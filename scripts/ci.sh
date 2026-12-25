#!/bin/sh
# 本地 CI：等价于 .github/workflows/test.yml（干净装依赖 + 单测），并额外跑
# 隔离 HOME 测试与同级的 pi-safety-gate 测试。GitHub Actions 暂因 gh token 缺
# `workflow` scope 推不上去，这个脚本 + .githooks/pre-push 充当本地门禁。
set -eu
cd "$(dirname "$0")/.."

echo "== npm ci（按 package-lock 干净安装，registry.npmjs.org）"
npm ci --no-audit --no-fund

echo "== npm test（pi-expert-workflows，自带 fixture，不依赖本机 ~/.pi）"
npm test

echo "== npm test（隔离 HOME，模拟干净 runner）"
TMPHOME="$(mktemp -d)"
trap 'rm -rf "$TMPHOME"' EXIT
HOME="$TMPHOME" npm test

if [ -d "../pi-safety-gate" ]; then
  echo "== npm test（pi-safety-gate）"
  (cd ../pi-safety-gate && npm test)
fi

echo "== local CI 全部通过"
