#!/usr/bin/env bash
# 云服务器一键启动（需要系统里已有 Node 18+）
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "没找到 node，请先装 Node.js 18 或更高版本：https://nodejs.org/zh-cn/download"
  exit 1
fi
mkdir -p logs
npm install --omit=dev
PORT="${PORT:-8080}"
(setsid nohup env PORT="$PORT" node server.js > logs/server.log 2>&1 &)
sleep 2
echo "已启动。本机测试：curl http://127.0.0.1:$PORT/api/health"
echo "日志：logs/server.log（停止：pkill -f 'node server.js'）"
