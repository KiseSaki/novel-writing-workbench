# 协作审阅服务

以 Node.js 24 运行 `node service/collaboration.mjs <UTF-8 配置文件>`。服务只监听 HTTPS，默认绑定 `127.0.0.1`。两端在「审阅收件箱」或写作页的「协作审阅」输入设备信任的 HTTPS 根地址和各自的身份密钥。书写端通过写作页的「协作审阅」明确发布该作品的已保存章题及正文。授权、建议和采纳状态随服务数据库保留。

配置文件包含 `database`（专用 SQLite 文件）、`key`（TLS 私钥路径）、`cert`（TLS 证书或证书链路径）、`host`、`port` 和 `accounts`。每个身份使用独立的 `id`、展示署名 `name`、布尔值 `author`、小写十六进制 `tokenHash`。服务管理员在受控目录维护配置、证书和 SQLite，备份恢复时同批保留数据库及身份 ID。内置监听器适用于受控主机或私有网络。服务的 TLS 证书须由 Windows 和 Android 信任，开发模拟器可以使用其调试信任根。

```powershell
node.exe -e "const {randomBytes,createHash}=require('node:crypto');const t=randomBytes(32).toString('base64url');console.log(t);console.log(createHash('sha256').update(t).digest('hex'))"
```

分别为作者、审阅者等身份运行该命令。第一行私下交给对应使用者，第二行填入 `tokenHash`。审阅身份的 `author` 填 `false`。一个作者身份可在其 Windows 和 Android 端分别连接。同一作品的首个投稿用固定稿须由其作者发布。其他身份由作者按作品授予「阅读」或「阅读并提建议」，也可撤销。切换身份或重启应用后按界面重新连接。撤权会拦截此后所有读取与提交请求，审阅者先前读到的内容已经交付。

作者自己的两端通过现有 WebDAV 路径保存或取得同一作品。开启协作服务不会更改个人同步设置。仅作者明确采纳时，本机才比较本章与建议所据固定稿，在同一事务中写正文和采纳前后的普通历史版本。个人同步依旧使用原有作品及历史格式。协作授权和建议存于服务的 SQLite 文件，书库恢复只覆盖本机作品数据。若本机已写入而服务确认中断，用发起设备上的同一书库和身份继续确认即可补传状态。应用为发起设备保留一个本机标识，清除应用数据会移除该标识。
