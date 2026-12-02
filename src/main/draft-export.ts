import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { independentTarget } from './file-target.ts'

export function createDraftExporter(dbPath: string, extension: '.txt' | '.zip' = '.txt') {
  return async (selectedPath: string, body: string | Uint8Array): Promise<boolean> => {
    if (path.extname(selectedPath).toLowerCase() !== extension) return false
    const destination = independentTarget(dbPath, selectedPath)
    if (!destination) return false

    // 先写独占的临时文件，再替换目录项，避免打开并截断对话框选中的文件。
    const staging = path.join(path.dirname(destination.target), `.workbench-draft-${randomUUID()}.tmp`)
    const file = await open(staging, 'wx')
    let replaced = false
    try {
      try {
        await file.writeFile(body, 'utf8')
      } finally {
        await file.close()
      }
      if (!destination.unchanged()) return false
      renameSync(staging, destination.target)
      replaced = true
      return true
    } finally {
      if (!replaced) await unlink(staging)
    }
  }
}
