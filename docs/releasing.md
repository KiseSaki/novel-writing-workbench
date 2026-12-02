# 维护者发版指南

### 首次设置 Android 签名

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 设置下列四个 repository secrets。

| 名称 | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | 正式签名库文件的完整 Base64 编码 |
| `ANDROID_KEYSTORE_PASSWORD` | 签名库口令 |
| `ANDROID_KEY_ALIAS` | 签名私钥的别名 |
| `ANDROID_KEY_PASSWORD` | 该私钥的口令 |

将签名库和恢复所需的信息做一份加密的离线备份。Android 根据应用 ID、签名和版本号判断能否覆盖安装。后续发版应沿用同一份签名库，丢失私钥会影响现有用户升级。不要把签名文件或口令提交到仓库。

### 发布一个版本

1. 在干净的工作区执行 `npm version 0.1.1 --no-git-tag-version`，将示例版本替换为本次的三段数字版本。这一步同时更新 `package.json` 和 `package-lock.json`。Windows 和 Android 都从 `package.json` 取版本号，Android 的 `versionCode` 按“主版本 × 1,000,000 + 次版本 × 1,000 + 修订版本”生成，次版本和修订版本各小于 1000。
2. 新建 `releases/v0.1.1.md`。第一行用 `# 网文创作工作台 v0.1.1 · 本版主题` 写 GitHub Release 的标题，空一行后写中文正文，说明用户可见的变化和升级注意事项。提交版本文件与发行说明。
3. 在 **Actions → 构建与发布 → Run workflow** 选择该提交所在分支，或者将该提交推到 `release/preflight` 分支预演。两个构建分别产出 Windows x64 ZIP 和已签名 Android APK，通过后生成 SHA-256 清单。预演产物可在运行的 **Artifacts** 下载。
4. 在已进入正式分支、且与预演一致的提交上执行 `git tag -a v0.1.1 -m "网文创作工作台 v0.1.1"` 和 `git push origin v0.1.1`。标签须与项目版本完全相符。两个正式包通过检查后，工作流上传 ZIP、APK 和 `SHA256SUMS.txt`，再公开 Release。

如遇临时故障，可在对应的 Actions 运行中重跑失败的任务。已经公开的同名版本保留原附件，需要更换内容时请发新版本。
