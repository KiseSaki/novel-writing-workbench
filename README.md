# 网文创作工作台

面向长篇连载作者的本地写作软件，支持 **Windows 和 Android**。正文按卷章编排，人物、场景和伏笔可以关联到具体原句。写到几十章以后，仍能从一张人物卡翻回第一次出场，从一条伏笔找到埋设和回收的位置。

**[下载正式版](#下载)** · [功能总览](#功能总览) · [作者手册](docs/author-guide.md) · [版本记录](https://github.com/KiseSaki/novel-writing-workbench/releases)

## 界面预览

同一部示例作品《潮汐档案》，同一章〈失联的灯塔〉。电脑左侧常驻卷章目录，手机把写作资料和章节菜单收在正文上方。点击任一截图可查看原图。

<p align="center">
  <a href="docs/images/writing-desk.png"><img src="docs/images/writing-desk.png" width="75%" alt="Windows 写作界面，左侧是卷章目录，右侧是〈失联的灯塔〉正文"></a>
  <a href="docs/images/writing-android.png"><img src="docs/images/writing-android.png" width="21%" alt="Android 写作界面，同一章正文上方显示本机保存状态、字数和章节菜单"></a>
</p>

## 功能总览

| 模块 | 可以做什么 |
| --- | --- |
| 大纲与场景 | 分别写总纲、卷纲和章纲。灵感可以先收集，再归入作品或章节，展开成带有视角、目标和冲突的场景卡。 |
| 正文与修订 | 离线写作、自动保存、跨卷移章、拆章与合章。停笔时留下段落便签，下次从原处接着写。章节历史支持双版本对照和回滚。 |
| 人物与世界设定 | 区分人物的首次提及和实际出场，登记地点、势力、物品和世界规则。系列作品可以引用共享设定，同时保留本书自己的描述。 |
| 剧情与时间线 | 按主线、支线整理事件和伏笔，查看临近回收的线索。用故事日期和地图路程核对人物能否按时抵达下一场戏。 |
| 改稿与审读 | 改动既定事实或试删场景前，查看可能受影响的后文。可做定向点评、盲读和听校，再回到相关段落处理。 |
| AI 创作辅助 | 自选模型分析章节，核对人物、事件、摘要的原文依据，确认后归入正式资料。书内问答可查看出处，也可选取片段续写、扩写、润色或试演角色口吻。 |
| 连载与发稿 | 用存稿日历安排更新，登记发稿时留存当时的正文，之后可与现稿对照。读者反馈和收入账本随作品整理。 |
| 协作与拼字 | 连接协作审阅服务后，可为审阅者指定作品，在固定稿上收集修改建议。接入 Matrix 后，可加入按字数或时长计的拼字房，参与作者讨论。 |
| 同步与备份 | 通过自己的 HTTPS WebDAV 按作品在电脑与手机间同步。两端都改稿时可预览差异、处理分歧。每台设备保留本地书库，支持整库备份与恢复。 |
| 导入与导出 | 导入 UTF-8 TXT 时可预览分章结果。完稿后可导出整本 TXT，或生成含分卷正文、大纲、人物卡和伏笔表的 ZIP。 |

日常写作、整理设定和查阅稿件均可离线进行。使用 AI 时，手动分析会先显示发送范围。若自行开启完章自动分析，标记章节完成时会将该章已保存的正文发给配置的模型。

## 下载

| 平台 | v0.1.0 安装包 | 运行要求 |
| --- | --- | --- |
| Windows | [下载 x64 便携版 ZIP](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-windows-x64.zip) | 在 64 位 Windows 上完整解压，运行 `NovelWritingWorkbench.exe`。 |
| Android | [下载已签名 APK](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-android.apk) | Android 6.0 及以上，系统 WebView 110 及以上。打开 APK 安装。 |

如果手机已有调试版和书稿，请先在旧版备份书库并核对备份，再更换安装包。[Android 调试版升级说明](docs/author-guide.md#从-android-调试版升级) · [v0.1.0 发行说明与 SHA-256 校验清单](https://github.com/KiseSaki/novel-writing-workbench/releases/tag/v0.1.0)

## 文档

- **写作与数据**　[电脑和手机同步](docs/author-guide.md#在另一台设备续写) · [连接 AI 模型](docs/author-guide.md#连接模型) · [备份与恢复](docs/author-guide.md#备份与恢复) · [导出书稿](docs/author-guide.md#导出书稿)
- **项目维护**　[版本记录](https://github.com/KiseSaki/novel-writing-workbench/releases) · [构建、签名与发布指南](docs/releasing.md)

<details>
<summary>从源码运行</summary>

桌面端使用 Electron、Vue 3 和 TypeScript，Android 端使用 Capacitor，两端都使用本机 SQLite。安装 Node.js 24，在仓库根目录用 PowerShell 启动桌面开发版。下列命令使用独立书库保存试写内容。

```powershell
npm.cmd ci
$env:WORKBENCH_DEV_DATA_DIR = Join-Path $PWD '.development/dev-library'
npm.cmd start
```

`npm.cmd run verify` 执行类型检查、测试和双端 Web 构建。`npm.cmd run package:win` 生成 Windows x64 应用目录。

构建 Android 调试包需要 JDK 21、Android SDK 35 和 Build Tools 34.0.0。生成的 APK 位于 `android/app/build/outputs/apk/debug/`。

```powershell
npm.cmd run android:sync
.\android\gradlew.bat -p android :app:assembleDebug
```

</details>
