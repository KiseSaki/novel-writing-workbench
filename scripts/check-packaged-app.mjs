import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { launch } from '../tests/windows-desktop.mjs'

// 从新书库启动打包后的程序，同时覆盖 SQLite、预加载桥接和写作窗口。
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'workbench-package-'))
await launch({ exe: path.resolve(process.argv[2]), dataDir, evidence: dataDir, launchFlags: [] }, '发布启动', async (ui) => {
  await ui.until("document.querySelector('.new-work h1')?.textContent === '新建作品'")
}, (ui) => ui.evaluate('setTimeout(() => window.close(), 0); true'))
