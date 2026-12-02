# 网文创作工作台

在 Windows 和 Android 上写同一本长篇小说。按卷、章离线写稿，给人物的首次出场和伏笔的埋设留下原文出处。几十章后再写到那个配角，打开人物卡就能翻回他出场的那句话。

**[下载与安装](#下载与安装)** · [写第一章](#写第一章) · [电脑和手机接着写](#电脑和手机接着写) · [AI 辅助](#可选的-ai-辅助) · [备份与找回稿件](#备份与找回稿件)

安装后就可以建书写作。想在手机上接着写时，再连接自己的 WebDAV。想让 AI 帮忙核对前文时，再配置模型。

![Windows 写作页。左侧按卷列出章节，右侧编辑《潮汐邮差》的〈潮声来信〉，移章后可以撤销。](docs/images/writing-desk.png)

## 下载与安装

下表可直接下载 **v0.1.0** 的两个正式发布包。[查看最新版本](https://github.com/KiseSaki/novel-writing-workbench/releases/latest) · [v0.1.0 发行说明](releases/v0.1.0.md)

| 设备 | 下载 v0.1.0 | 如何打开 |
| --- | --- | --- |
| Windows x64 | [便携版 ZIP · 178 MiB](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-windows-x64.zip) | 完整解压，双击 `NovelWritingWorkbench.exe`。更新时将新版解压到新目录即可。 |
| Android | [正式签名 APK · 10.4 MiB](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-android.apk) | 在手机上打开 APK，按系统提示安装。需要 Android 6.0 或以上，WebView 110 或以上。 |

如需核对下载，在 PowerShell 运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '下载文件的完整路径'`，将结果与同名文件的记录对照。[下载 v0.1.0 校验清单](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/SHA256SUMS.txt)

**已装过 Android 调试版？** 如果系统提示签名不同，先用旧版进入「书架工具 → 书库设置 → 手动备份书库」，把备份保存到「下载」等卸载后仍可访问的位置。再从「从文件恢复」选中这份文件，核对预览里的作品数和章节数后取消。确认备份可读，再卸载旧版、安装发布版，在同一入口恢复书库，重新配置 WebDAV 和模型连接。

## 写第一章

1. **建书。** Windows 首屏填写书名、初始卷名和首章章题，点「开始写作」。Android 从书架点「新建作品」，输入书名，在卷章目录里点「新建卷」和「＋ 新建章」，再点章名。
2. **落笔。** 直接输入正文，停输后自动保存。电脑可按 `Ctrl+S`，手机可点「保存」。在章节工具菜单的「正文排版」里调整字号与行距，两台设备各自记住偏好。
3. **接着写。** 停笔时可在段落旁留一条便签，写下下一句的打算。下次在电脑重开最近章节，或从手机书架点「继续写作」。

手里已有旧稿时，点「导入旧稿」，选择一份不超过 16 MiB 的 UTF-8 TXT。单独占一行的「第1章 雨过渡口」一类章题可用于分章，确认导入前可以核对章题和正文。

## 长篇写到中途，可以这样用

| 写作时遇到的事 | 工作台里的做法 |
| --- | --- |
| 突然想到一场戏，还不知道放在哪章 | 先记进「灵感收集箱」。定好归属章后选「带入场景」，补上视角、目标、冲突和结局。写出正文后，可以把场景卡关联到对应段落。 |
| 大纲要改，这一章更适合下一卷 | 在卷章目录选择目标卷和插入位置。移动的是原章，历史、人物出场和伏笔仍关联它。手机先点「编排卷章」。 |
| 想不起一个人何时被提到、何时真正出场 | 从人物卡查看两类记录，点出处回到原章。地点、势力、物品和世界规则也可随书整理。 |
| 支线写了几卷，忘了哪条伏笔还没收 | 在剧情资料里选择对应的剧情线，筛出临近计划章或已逾期的伏笔。打开条目看埋设引句和回收章，点「跳回原文」重读当时的写法。原句已改动时会提示重新定位。 |
| 准备写下一章，想让 AI 核对前文 | 提交前预览发送范围，用章节分析提取候选资料，逐条确认或修正，也可从书内问答查看带出处的答案。 |
| 完本后想把全书带走 | Windows 从「作品工具」、Android 从作品目录的「作品菜单」导出。整本 TXT 按卷章顺序连成一稿，作品 ZIP 按卷分章，并附大纲、人物卡和伏笔表。 |

## 电脑和手机接着写

每台设备各自保存一份本地书库。要在同一部作品上接力写作，准备一个两端都能访问的 HTTPS WebDAV 服务。服务需支持强 ETag 和条件写入，以便工作台识别远端在你写稿期间发生的改动。

1. 电脑打开「书库工具 → WebDAV 同步」，手机打开「作品同步」。在两台设备填写相同的 HTTPS 服务地址、专用目录、账户和应用密码，完成连接验证。
2. 在已有稿件的设备上选**本机的作品**，点「预览同步」，核对书名和方向后「确认上传」。在另一台设备读取远端目录，选刚上传的那部书并「确认下载」。同名作品可通过作品 UUID 区分。
3. 换设备前确认上一台已保存并完成同步，再在另一台取回。首次手动同步后，可以在每台设备上分别为这本书开启自动同步。离线时继续写，联网后再对照改动。

如果两边都改了同一章，打开同步预览对照两份稿件，选择或合并要保留的文字。WebDAV 服务端可以读取上传的作品内容，请选自己信任的服务。连接凭据、模型密钥和本机显示偏好由各台设备分别保管。

## 可选的 AI 辅助

写正文、列大纲、登记人物和查找已有资料都可以离线完成。需要 AI 时，打开「模型设置」，填写支持 Chat Completions 的 HTTPS 接口完整地址（例如以 `/v1/chat/completions` 结尾）、模型名和密钥。Windows 可从「书库工具」进入，手机也可从分析或创作界面进入模型设置。

例如，写完一章后想给下一卷留一份可靠的前情提要，可以这样做。

1. 保存正文，打开「分析本章知识」，在发送预览里核对本次使用的章节和资料，再提交给所选模型。
2. 打开返回的章节摘要，对照引用的原句，改准摘要后确认。如果同一句话出现多次，先选对出处。
3. 下次写到这段前情时，从「已确认摘要」点「打开摘要原句」，重读上下文。人物、事件和伏笔候选也可分别核对后采纳。

若开启「完章自动分析」，以后标记章节完成时会发送该章已保存的正文全文。分析结果仍需作者确认。模型服务商按其账户规则计费。

## 备份与找回稿件

| 想找回什么 | 操作 |
| --- | --- |
| 刚改过的一章 | 打开「章节历史」比较留存版本，确认后回滚。工作台会保留回滚前的稿件。遇到正文尚未保存的提示，可先另存草稿或重试保存。 |
| 整个本机书库 | Windows 打开「书库工具 → 书库与备份」，Android 打开「书架工具 → 书库设置」。手动备份到自己选的位置。恢复前先预览书库范围，确认后会替换当前整库，并留下恢复前副本。 |
| 一份能直接阅读的书稿 | 导出整本 TXT 或作品 ZIP。若准备换机或卸载应用，同时做一份可从「书库设置」恢复的书库备份。 |

本机当天首次改稿前会建立日备份，最多保留七份。Windows 默认书库位于 `%APPDATA%\NovelWritingWorkbench-Dev\library.sqlite`，可从「书库与备份」打开所在目录。开发版和发布版沿用这一位置。整库恢复后，先检查最近章节，再按需重新开启作品自动同步。

<details>
<summary>Windows 恢复中断，活动书库无法打开</summary>

启动时按提示选择「确认使用此保护副本」，记下显示的副本路径并退出应用。把活动的 `library.sqlite` 和同目录仍存在的 `library.sqlite-journal`、`library.sqlite-wal`、`library.sqlite-shm` 一起移到另一个目录留存。将刚才确认的保护副本**复制**到原书库位置并命名为 `library.sqlite`，然后重新启动。

</details>

## 从源码运行

桌面端使用 Electron、Vue 3、TypeScript 和 SQLite，Android 端使用 Capacitor 和本机 SQLite。项目锁定 Node.js 24。以下命令在仓库根目录运行。

```powershell
npm.cmd ci --registry=https://registry.npmjs.org
$env:WORKBENCH_DEV_DATA_DIR = Join-Path $PWD '.development/dev-library'
npm.cmd start
```

`WORKBENCH_DEV_DATA_DIR` 使用绝对路径，使开发试写拥有独立书库。`npm.cmd run verify` 运行类型检查、单元测试和两端 Web 构建。`npm.cmd run package:win` 生成 Windows x64 应用目录。

Android 开发需要 JDK 21、Android SDK 35 和 Build Tools 34.0.0。运行以下命令即可生成调试 APK。

```powershell
npm.cmd run android:sync
.\android\gradlew.bat -p android :app:assembleDebug
```

调试 APK 位于 `android/app/build/outputs/apk/debug/`。公开发行包、各版变更和 SHA-256 校验值见 [GitHub Releases](https://github.com/KiseSaki/novel-writing-workbench/releases)。

维护者发布新版本时，可按[发版指南](docs/releasing.md)设置签名、预演构建并推送标签。
