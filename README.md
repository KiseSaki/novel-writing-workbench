# 网文创作工作台

一款给长篇连载作者用的离线写作工具。在电脑上按卷写稿，在手机上接着写。每本书都有自己的大纲、人物档案和剧情线。写到老角色再次登场时，点开人物卡，就能翻回他初次露面的那一段。

## 下载

| 平台 | v0.1.0 正式版 | 安装方式 |
| --- | --- | --- |
| Windows x64 | [下载便携版 ZIP](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-windows-x64.zip) | 完整解压，双击 `NovelWritingWorkbench.exe`。 |
| Android 6.0 及以上 | [下载 APK](https://github.com/KiseSaki/novel-writing-workbench/releases/download/v0.1.0/NovelWritingWorkbench-0.1.0-android.apk) | 用手机打开安装，需 Android System WebView 110 或以上。 |

装过 Android 调试版且已有书稿的作者，请先备份书库，再更换安装包。[调试版升级步骤](docs/author-guide.md#从-android-调试版升级) · [最新发行说明与校验清单](https://github.com/KiseSaki/novel-writing-workbench/releases/latest)

![Windows 写作界面，左侧是《潮汐邮差》的卷章目录，右侧是正在编辑的〈潮声来信〉。](docs/images/writing-desk.png)

## 写一部长篇

- **列大纲。** 总纲管整部书，卷纲写这一卷的冲突，章纲记下一章要发生的事。一时放不进大纲的点子可以先收进灵感箱，等找到合适的章节，再把它展开成场景。
- **写正文。** 稿件在本机自动保存。想把一章移到下一卷，可以直接调整卷章顺序。改稿时能对照章节历史，完稿后能导出整本 TXT，也能把分章正文和故事资料一起导出为 ZIP。
- **管设定和伏笔。** 人物档案分别记录「第一次被提到」和「第一次真正出场」。地点、势力、物品可以随书整理。伏笔能挂在主线或支线上，保留埋设原句和回收章，临近计划章时可以集中查看。
- **用 AI 查前文。** 接入自己的模型后，可以分析章节、整理摘要，或就书中事实提问并查看出处。分析得到的人物、事件和伏笔先由你对照原文，确认后才写入故事资料。

## 写第一章

- **电脑建书**　填写书名、初始卷名和首章章题，点「开始写作」。
- **手机建书**　在书架点「新建作品」，输入书名，再点「新建卷」「＋ 新建章」。点章名就能写正文。
- **导入已有书稿**　点「导入旧稿」，打开 UTF-8 TXT，核对分章预览后确认。

写作和查阅资料都可以离线进行。如果要换设备续写，可按作品同步到自己的 HTTPS WebDAV。第一次从有稿的一端上传，再到另一端选择同一本书下载。[设置双端同步](docs/author-guide.md#在另一台设备续写)

**使用手册**　[接入 AI](docs/author-guide.md#连接模型) · [备份与找回稿件](docs/author-guide.md#备份与恢复) · [导出作品](docs/author-guide.md#导出书稿)

<details>
<summary>开发者入口 · 从源码运行与构建</summary>

桌面端使用 Electron、Vue 3、TypeScript 和 SQLite。Android 端使用 Capacitor 和本机 SQLite。安装 Node.js 24 后，在仓库根目录用 PowerShell 启动桌面开发版。以下命令为试写指定独立的数据目录。

```powershell
npm.cmd ci
$env:WORKBENCH_DEV_DATA_DIR = Join-Path $PWD '.development/dev-library'
npm.cmd start
```

`npm.cmd run verify` 运行类型检查、测试和双端构建。`npm.cmd run package:win` 生成 Windows x64 应用目录。

构建 Android 调试包还需 JDK 21、Android SDK 35 和 Build Tools 34.0.0。在根目录运行以下命令，APK 会生成在 `android/app/build/outputs/apk/debug/`。

```powershell
npm.cmd run android:sync
.\android\gradlew.bat -p android :app:assembleDebug
```

正式版由 GitHub Actions 随版本标签构建、签名并发布。[维护者发版指南](docs/releasing.md)

</details>
