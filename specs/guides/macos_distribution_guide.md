# macOS 应用分发方案

## 概述

MyAgents 在 Mac App Store 外分发。发布产物使用 Developer ID Application 签名并经 Apple 公证，由对应架构的 DMG 和 updater 包交付。

## 前置条件

- 可签发 Developer ID Application 证书的 Apple Developer 团队。
- 已完成 [MyAgents 构建环境](build_and_release_guide.md#构建脚本) 准备的 macOS 主机。
- 可供 `notarytool` 使用的 Apple 公证凭据。

## 第一步：创建证书签名请求 (CSR)

1. 打开 **钥匙串访问** (Keychain Access)
2. 菜单栏：钥匙串访问 → 证书助理 → 从证书颁发机构请求证书
3. 填写：
   - 用户电子邮件：你的 Apple ID
   - 常用名称：你的名字
   - 选择「存储到磁盘」
4. 保存 `.certSigningRequest` 文件

---

## 第二步：在 Apple Developer 创建证书

1. 登录 [Apple Developer](https://developer.apple.com/account)
2. 进入 **Certificates, Identifiers & Profiles**
3. 点击 **Certificates** → **+** 创建新证书
4. 选择 **Developer ID Application**（App Store 外分发必选）
5. 上传第一步创建的 CSR 文件
6. 下载生成的 `.cer` 证书文件
7. 双击安装到钥匙串

### 验证证书安装

```bash
security find-identity -v -p codesigning
```

应该看到类似输出：
```
1) XXXXXXXX "Developer ID Application: Your Name (TEAM_ID)"
```

---

## 第三步：创建 App Store Connect API 密钥

用于自动化公证流程：

1. 登录 [App Store Connect](https://appstoreconnect.apple.com)
2. 用户和访问 → 集成 → 团队密钥
3. 点击 **+** 生成新密钥
4. 名称：`Notarization Key`
5. 权限：`Developer`（最小权限原则）
6. 下载 `.p8` 私钥文件（**只能下载一次！**）
7. 记录：
   - **Issuer ID**: 页面顶部显示
   - **Key ID**: 密钥列表中显示

---

## 第四步：配置环境变量

在 `~/.zshrc` 或项目 `.env` 文件中添加：

```bash
# 签名身份（从 security find-identity 输出获取）
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAM_ID)"

# Team ID（在 Apple Developer 会员页面查看）
export APPLE_TEAM_ID="XXXXXXXXXX"

# API 密钥认证（推荐方式）
export APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
export APPLE_API_KEY="XXXXXXXXXX"
export APPLE_API_KEY_PATH="/path/to/AuthKey_XXXXXXXXXX.p8"
```

刷新环境：
```bash
source ~/.zshrc
```

---

## 第五步：核对 Tauri 配置

`src-tauri/tauri.conf.json` 已声明最低系统版本与签名时使用的 `Entitlements.plist`。发布入口从环境读取 Developer ID；麦克风录音要求签名产物保留 `com.apple.security.device.audio-input` entitlement。签名配置变更后重新构建、验证并启动对应的 `.app`。

## 第六步：构建签名并公证的应用

```bash
# 从 .env 加载签名配置，选择 Apple Silicon、Intel 或分别构建两种架构
./build_macos.sh
```

构建脚本为当次目标的原生资源签名，再由 Tauri 签名并提交应用。Apple 返回公证结果后，Tauri 附加票据并生成 DMG 和更新包。构建入口校验应用签名、票据和 Gatekeeper 评估结果。构建选项和产物清单见 [构建与发布指南](build_and_release_guide.md#构建脚本)。

## 第七步：验证签名和公证

按所选架构检查产物。Apple Silicon 与 Intel 各有独立的目标目录。

```bash
target=aarch64-apple-darwin  # Intel 使用 x86_64-apple-darwin
bundle_dir="src-tauri/target/$target/release/bundle"
app="$bundle_dir/macos/MyAgents.app"

codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
spctl --assess --type exec --verbose=2 "$app"
```

官网以 `$bundle_dir/dmg/` 中的已验证安装包为发布输入。应用内更新使用同一目标的 `.app.tar.gz` 与 `.sig`。

## 常见问题

### Q: 已编译并签名，但公证报 `HTTPClientError.connectTimeout`

这是 `notarytool` 连接公证服务时失败；`dead_code` 编译警告和 `replacing existing signature` 不是这个错误的原因。仅凭该消息不能确定是 Apple API、上传端点还是代理链路超时，也不能认定 Apple 已拒绝产物。

先检查当前构建终端的网络路径（以下请求不携带凭据）：

```bash
curl --connect-timeout 10 --max-time 20 -I https://appstoreconnect.apple.com/notary/v2/submissions
curl --connect-timeout 10 --max-time 20 -I https://notary-submissions-prod.s3.us-west-2.amazonaws.com
```

收到 401/403 等 HTTP 响应代表已建立连接，不代表认证或上传成功；连接/TLS 错误则应检查 VPN、代理、防火墙和网络。浏览器可访问 Apple 不代表构建终端或 `notarytool` 使用了相同网络路径。

网络恢复后重新运行 `./build_macos.sh`，既有 Cargo 缓存可复用。若仅重试打包，必须确认源码、业务 bundle 和 staging 资源仍与失败的同一 target 对应；在仓库根目录加载原 `.env` 后，可用 `PATH="$PWD/scripts/macos-notary-tools:$PATH" npm exec tauri bundle -- --target aarch64-apple-darwin`（Intel 改用 `x86_64-apple-darwin`）。资源或代码已经变化时应重新完整构建，避免打包混合产物。

如已有 submission ID，先用 `notarytool info` / `log` 和原认证方式查询结果。正式构建默认使用普通 S3 入口，可在本地 `.env` 中加 `APPLE_NOTARY_S3_ACCELERATION=1` 来改用加速入口。上面的单独打包命令也会读取此设置，前提是加载 `.env` 时导出变量。`notarytool --timeout` 只控制等待公证结果的时限。正式发布需要完成签名、公证和票据附加。

参考：[Apple 公证工作流](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)、[Tauri CLI 2.11.4 公证实现](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.4/crates/tauri-macos-sign/src/lib.rs)。

### Q: 编译成功，但打包报 `failed to remove extra attributes from app bundle: failed to run xattr`

Tauri CLI 2.11.4 在签名前对 `.app` 执行 `xattr -crs`，简略错误会隐藏具体文件路径。可对失败的构建副本执行同一命令查看底层错误：

```bash
/usr/bin/xattr -crs src-tauri/target/debug/bundle/macos/MyAgents.app
```

如果失败路径属于 DSH 资源，检查 staging 文件的权限，使用正式入口或 Dev 的显式 handoff 选项重新准备并构建。handoff 准备在独立副本中规范打包权限并校验内容；保留原交付物用于重新验证。权限和来源见 [Integrated DSH 构建来源](../tech_docs/build_resource_preparation.md#integrated-dsh-构建来源)。

### Q: 公证失败怎么办？

查看详细错误：
```bash
xcrun notarytool log <submission-id> --keychain-profile "notarytool-profile"
```

### Q: 用户打开时仍显示「无法验证开发者」

可能原因：
1. 公证未完成 - 等待几分钟后重试
2. 需要 staple - 运行 `xcrun stapler staple Your.app`
3. 用户离线 - 首次运行需要联网验证

### Q: 推送标签后为什么没有生成 macOS 产物？

仓库的 `Release (Disabled)` workflow 当前停用。正式 macOS 构建与上传使用 `build_macos.sh`、`publish_release.sh`。凭据和发布步骤见 [构建与发布指南](build_and_release_guide.md#完整发布流程)。

## 检查清单

- [ ] 创建 CSR 文件
- [ ] 创建 Developer ID Application 证书
- [ ] 安装证书到钥匙串
- [ ] 创建 App Store Connect API 密钥
- [ ] 配置环境变量
- [ ] 运行带签名的构建
- [ ] 用 `codesign -d --entitlements :- MyAgents.app` 确认录音 entitlement 已进入签名产物
- [ ] 验证签名和公证
- [ ] 测试在新 Mac 上安装
