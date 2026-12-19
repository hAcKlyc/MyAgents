#!/bin/bash
# MyAgents 开发环境初始化脚本
# 首次 clone 仓库后运行此脚本

set -e

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

# Linux system dependency installation is shared with both build entry points.
# Node 24/npm and rustup are developer prerequisites, as on the other platforms.
if [[ "$(uname -s)" == "Linux" ]]; then
    "${PROJECT_DIR}/build_linux.sh" --install-deps
fi

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

echo ""
echo -e "${BLUE}╔═══════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║${NC}  ${GREEN}🤖 MyAgents 开发环境初始化${NC}              ${BLUE}║${NC}"
echo -e "${BLUE}╚═══════════════════════════════════════════╝${NC}"
echo ""

# 检查依赖
check_install() {
    local name=$1
    local check_cmd=$2
    local install_hint=$3
    
    echo -n "  检查 $name... "
    if eval "$check_cmd" &> /dev/null; then
        echo -e "${GREEN}✓${NC}"
        return 0
    else
        echo -e "${RED}✗${NC}"
        echo -e "    ${YELLOW}请安装: $install_hint${NC}"
        return 1
    fi
}

# Bootstrap cannot depend on node_modules. Compare stable release components
# numerically (sort -V is unavailable on macOS); npm enforces the same ranges
# from package.json during install and every build command.
version_at_least() {
    local actual="${1#v}" minimum="$2" i
    local actual_parts minimum_parts
    [[ "$actual" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
    IFS=. read -r -a actual_parts <<< "$actual"
    IFS=. read -r -a minimum_parts <<< "$minimum"
    for ((i = 0; i < 3; i++)); do
        ((10#${actual_parts[i]} > 10#${minimum_parts[i]})) && return 0
        ((10#${actual_parts[i]} < 10#${minimum_parts[i]})) && return 1
    done
    return 0
}

echo -e "${BLUE}[1/6] 检查依赖${NC}"
MISSING=0

check_install "Node.js >=24.14.0" "version_at_least \"\$(node --version 2>/dev/null)\" 24.14.0" "Node.js >=24.14.0（.nvmrc 提供推荐版本）" || MISSING=1
check_install "npm >=11.15.0" "version_at_least \"\$(npm --version 2>/dev/null)\" 11.15.0" "npm >=11.15.0" || MISSING=1
check_install "Rust" "rustc --version" "https://rustup.rs" || MISSING=1
check_install "Cargo" "cargo --version" "随 Rust 安装" || MISSING=1
check_install "rustup" "rustup --version" "https://rustup.rs" || MISSING=1

echo ""
if [ $MISSING -eq 1 ]; then
    echo -e "${RED}请先安装上述缺失的依赖，然后重新运行此脚本${NC}"
    exit 1
fi
if [[ "$(uname -s)" == "Linux" ]]; then
    node -e 'if (Number(process.versions.node.split(".")[0]) !== 24) throw new Error("Ubuntu development requires Node.js 24")'
fi

# 固定 Rust toolchain/components，避免 rustfmt/clippy 或 IDE 使用系统 Rust 漂移。
echo -e "${BLUE}[2/6] 准备 Rust toolchain / components${NC}"
"${PROJECT_DIR}/scripts/ensure_rust_toolchain.sh"
echo ""

# 原生推理 owner 按 host target 和 exact prepared cache 判断是否真的需要
# CMake/Python/compiler；在任何大下载或依赖安装前给出权威恢复提示。
echo -e "${BLUE}[2.5/6] 检查原生推理构建依赖${NC}"
node "${PROJECT_DIR}/scripts/prepare-native-inference.mjs" --check-prerequisites
echo -e "${GREEN}✓ 原生推理构建依赖检查完成${NC}"
echo ""

# 下载 Node.js 二进制（Sidecar + MCP Server + 社区工具 统一 runtime）
echo ""
echo -e "${BLUE}[3/6] 下载 Node.js 运行时${NC}"
"${PROJECT_DIR}/scripts/download_nodejs.sh"
echo ""

# 安装依赖（使用 npm — v0.2.0 起不再依赖 Bun）
echo -e "${BLUE}[4/6] 安装依赖${NC}"
npm install
if [[ "$(uname -s)" == "Darwin" ]]; then
    echo -e "  ${CYAN}Validating Claude Agent SDK native package...${NC}"
    "${PROJECT_DIR}/scripts/ensure_claude_sdk_package.sh"
fi
# Rebuild native addons (e.g. better-sqlite3) against bundled Node.js ABI —
# system `node` may differ in NODE_MODULE_VERSION and produce binaries that
# crash in our runtime with ERR_DLOPEN_FAILED.
NODE_BIN="${PROJECT_DIR}/src-tauri/resources/nodejs/bin/node"
if [ -x "$NODE_BIN" ]; then
    echo -e "  ${CYAN}Rebuilding native addons against bundled Node...${NC}"
    PATH="${PROJECT_DIR}/src-tauri/resources/nodejs/bin:$PATH" npm rebuild
fi
echo -e "${GREEN}✓ 依赖安装完成${NC}"
echo ""

# 安装 Rust 依赖
echo -e "${BLUE}[5/6] 检查 Rust 依赖${NC}"
if [[ "$(uname -s)" == "Linux" ]]; then
    # Bundle resources do not exist until preparation below. Fetch explicitly;
    # a failed cargo check is not evidence of a successfully compiled app.
    cargo fetch --manifest-path src-tauri/Cargo.toml --locked
else
    cd src-tauri
    cargo check --quiet 2>/dev/null || cargo fetch
    cd ..
fi
echo -e "${GREEN}✓ Rust 依赖准备完成${NC}"
echo ""

# 准备 host target 的离线文档与语音推理资源。setup 完成后用户可直接运行
# `npm run tauri:dev`；prepare owner 校验 fingerprint，命中时复用构建结果并重新投影资源。
echo -e "${BLUE}[6/6] 准备离线文档与语音推理资源${NC}"
if [[ "$(uname -s)" == "Linux" ]]; then
    "${PROJECT_DIR}/build_linux.sh" --prepare
else
    node "${PROJECT_DIR}/scripts/prepare-native-inference.mjs"
fi
echo -e "${GREEN}✓ 原生推理资源 ready${NC}"
echo ""

# 完成
echo -e "${BLUE}✓ 初始化完成!${NC}"
echo ""
echo -e "${GREEN}═══════════════════════════════════════════${NC}"
echo -e "${GREEN}  开发环境准备就绪!${NC}"
echo -e "${GREEN}═══════════════════════════════════════════${NC}"
echo ""
echo "  后续步骤:"
echo ""
echo "  ${BLUE}开发模式:${NC}"
echo "    ./start_dev.sh"
echo ""
echo "  ${BLUE}运行 Tauri 应用:${NC}"
echo "    npm run tauri:dev"
echo ""
if [[ "$(uname -s)" == "Linux" ]]; then
    echo "  Ubuntu 开发版（构建并启动）: ./build_dev_linux.sh"
    echo "  Ubuntu 开发版（仅构建）: ./build_dev_linux.sh --build-only"
    echo "  Ubuntu 安装包: ./build_linux.sh"
else
    echo "  ${BLUE}构建 macOS 安装包:${NC}"
    echo "    ./build_macos.sh"
fi
echo ""
