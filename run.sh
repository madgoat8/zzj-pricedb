#!/bin/bash

# ZJ-PriceDB 运行脚本
# 使用: ./run.sh [命令]

set -e

# 可选：设置网络代理
# export https_proxy=http://127.0.0.1:7890

case "$1" in
  dev)
    echo "启动开发模式..."
    cargo tauri dev
    ;;
  build)
    echo "生产构建..."
    cargo tauri build
    ;;
  frontend)
    echo "启动前端开发服务器..."
    npm run dev
    ;;
  test)
    echo "运行测试..."
    npm run test
    ;;
  *)
    echo "使用方法: ./run.sh <命令>"
    echo ""
    echo "可用命令:"
    echo "  dev       启动开发模式 (Vite + Tauri)"
    echo "  build     生产构建"
    echo "  frontend  仅启动前端"
    echo "  test      运行测试"
    exit 1
    ;;
esac