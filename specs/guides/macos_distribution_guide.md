# macOS 签名与公证配置指南

MyAgents 在 Mac App Store 外分发，正式包须经 Developer ID Application 签名与 Apple 公证。本文档覆盖**一次性证书与 API Key 配置、权限核对与公证排障**；`.env` 完整模板、构建选项与上传步骤见 [构建与发布指南](build_and_release_guide.md#构建脚本)。

## 前置条件

- 具备 Developer ID Application 签发权限的 Apple Developer 团队；
- 已完成基础构建环境准备的 macOS 主机（见 [构建与发布指南](build_and_release_guide.md#构建脚本)）。

---

## 一次性配置步骤

### 1. 创建证书签名请求（CSR）

1. 打开 **钥匙串访问**（Keychain Access）→ 菜单栏「证书助理 → 从证书颁发机构请求证书」；
2. 填写 Apple ID 邮箱与常用名称，选择「存储到磁盘」，保存 `.certSigningRequest`。

### 2. 创建并安装 Developer ID Application 证书

1. 登录 [Apple Developer](https://developer.apple.com/account) → **Certificates, Identifiers & Profiles** → **Certificates** → **+**；
2. 选择 **Developer ID Application**（App Store 外分发必选），上传 CSR，下载 `.cer` 并双击导入钥匙串；
3. 验证证书可见：
   ```bash
   security find-identity -v -p codesigning
   # 预期包含：Developer ID Application: Your Name (TEAM_ID)
   ```

### 3. 创建 App Store Connect API 密钥

1. 登录 [App Store Connect](https://appstoreconnect.apple.com) → **用户和访问 → 集成 → 团队密钥** → **+**；
2. 名称填 `Notarization Key`，权限选 `Developer`（最小权限），下载 `.p8` 私钥（**仅可下载一次**）；
3. 记录页面上的 **Issuer ID** 与 **Key ID**。

### 4. 配置凭据与核对 Entitlements

将上述 `APPLE_SIGNING_IDENTITY`、`APPLE_TEAM_ID`、`APPLE_API_ISSUER`、`APPLE_API_KEY`、`APPLE_API_KEY_PATH` 填入仓库 `.env`（完整模板见 [环境配置参考](build_and_release_guide.md#环境配置参考)）。

`src-tauri/tauri.conf.json` 已声明最低系统版本与 `Entitlements.plist`。签名产物必须保留麦克风权限 `com.apple.security.device.audio-input`，变更后重新构建并复核。

---

## 签名与公证验证

运行 `./build_macos.sh` 完成签名与公证后，按目标架构验证产物（Apple Silicon 用 `aarch64-apple-darwin`，Intel 用 `x86_64-apple-darwin`）：

```bash
target=aarch64-apple-darwin
app="src-tauri/target/$target/release/bundle/macos/MyAgents.app"

codesign --verify --deep --strict --verbose=2 "$app"
codesign -d --entitlements :- "$app"
xcrun stapler validate "$app"
spctl --assess --type exec --verbose=2 "$app"
```

---

## 常见问题

### 公证报 `HTTPClientError.connectTimeout`

这是 `notarytool` 连接公证服务超时（编译期 `dead_code` 警告与 `replacing existing signature` 均与此无关），不能凭此认定 Apple 拒绝了产物。先在构建终端测试连通性（不携带凭据）：

```bash
curl --connect-timeout 10 --max-time 20 -I https://appstoreconnect.apple.com/notary/v2/submissions
curl --connect-timeout 10 --max-time 20 -I https://notary-submissions-prod.s3.us-west-2.amazonaws.com
```

返回 `401` / `403` 说明链路已通；连接或 TLS 超时则排查 VPN、代理或防火墙（浏览器可访问不代表终端走同一链路）。

- 正式构建默认通过 `scripts/macos-notary-tools/xcrun` 传入 `--no-s3-acceleration`；如需改用加速入口，在 `.env` 中设置 `APPLE_NOTARY_S3_ACCELERATION=1`（原理见 [macOS 公证上传](../tech_docs/build_resource_preparation.md#macos-公证上传)）。
- 网络恢复后可直接重跑 `./build_macos.sh`（复用 Cargo 缓存）。若确认源码、业务 bundle 与 staging 仍属于失败的同一目标，也可加载并导出 `.env` 后仅重跑打包：
  ```bash
  PATH="$PWD/scripts/macos-notary-tools:$PATH" npm exec tauri bundle -- --target aarch64-apple-darwin
  ```
- 参考：[Apple 公证工作流](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)、[Tauri CLI 2.11.4 公证实现](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.4/crates/tauri-macos-sign/src/lib.rs)。

### 打包报 `failed to remove extra attributes from app bundle: failed to run xattr`

Tauri 2.11.4 在签名前对 `.app` 执行 `xattr -crs`，外层错误可能隐藏具体文件。手动复现查看底层报错：

```bash
/usr/bin/xattr -crs src-tauri/target/<target>/<profile>/bundle/macos/MyAgents.app
```

若报错路径属于 DSH 资源，检查 staging 文件权限并使用正式入口或显式 handoff 选项重新准备并构建（详见 [Integrated DSH 构建来源](../tech_docs/build_resource_preparation.md#integrated-dsh-构建来源)）。

### 公证被拒，如何查看详细日志？

使用与构建一致的 App Store Connect API Key 参数查询公证日志：

```bash
xcrun notarytool log <submission-id> \
  --key "$APPLE_API_KEY_PATH" \
  --key-id "$APPLE_API_KEY" \
  --issuer "$APPLE_API_ISSUER"
```

### 用户打开时仍提示「无法验证开发者」

依次排查：① 公证尚未完成；② 票据未附加（运行 `xcrun stapler staple MyAgents.app`）；③ 用户首次打开时离线导致 Gatekeeper 无法联机校验。

### 推送标签后为何没有自动构建 macOS 产物？

仓库 `Release (Disabled)` workflow 当前停用，正式发布统一经本地 `build_macos.sh` 与 `publish_release.sh` 完成（见 [完整发布流程](build_and_release_guide.md#完整发布流程)）。

---

## 首次配置检查清单

- [ ] 创建 CSR 并签发安装 Developer ID Application 证书
- [ ] 创建 App Store Connect API 密钥并写入 `.env`
- [ ] 运行 `./build_macos.sh` 完成签名与公证
- [ ] 通过 `codesign`、`entitlements`（含录音权限）、`stapler` 与 `spctl` 校验
- [ ] 在干净 macOS 机器上验证安装与首次启动
