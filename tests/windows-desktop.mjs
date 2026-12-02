import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const command = promisify(execFile)
const nativeScript = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
chcp 65001 | Out-Null
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class WorkbenchDialogNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct Bounds { public int Left, Top, Right, Bottom; }
  public static string FoundControls = "";
  public static string FoundTitle = "";
  public static string FoundWindows = "";
  public static string ConfirmCaption = "";
  private delegate bool EnumProc(IntPtr window, IntPtr state);
  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumProc callback, IntPtr state);
  [DllImport("user32.dll")]
  private static extern bool EnumChildWindows(IntPtr window, EnumProc callback, IntPtr state);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr window, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr window, StringBuilder text, int max);
  [DllImport("user32.dll")]
  private static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")]
  private static extern IntPtr GetParent(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessage(IntPtr hWnd, uint message, IntPtr wParam, string text);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")]
  private static extern IntPtr ReadMessage(IntPtr hWnd, uint message, IntPtr wParam, StringBuilder text);
  [DllImport("user32.dll")]
  public static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")]
  public static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
  public static IntPtr[] Find(int pid, string title) {
    IntPtr[] result = new IntPtr[3];
    FoundControls = "";
    FoundWindows = "";
    EnumWindows((window, state) => {
      int owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner != pid) return true;
      var text = new StringBuilder(256);
      GetWindowText(window, text, text.Capacity);
      var windowClass = new StringBuilder(32);
      GetClassName(window, windowClass, windowClass.Capacity);
      FoundWindows += windowClass.ToString() + " " + text.ToString() + "; ";
      bool confirmation = String.IsNullOrEmpty(title);
      if (confirmation ? windowClass.ToString() != "#32770" : text.ToString() != title) return true;
      FoundTitle = text.ToString();
      result[0] = window;
      var edits = new List<IntPtr>();
      EnumChildWindows(window, (child, childState) => {
        int id = GetDlgCtrlID(child);
        var className = new StringBuilder(32);
        GetClassName(child, className, className.Capacity);
        string name = className.ToString();
        if (name == "Edit") {
          edits.Add(child);
          int parent = GetDlgCtrlID(GetParent(child));
          if (id == 1148 || parent == 1148) result[1] = child;
          FoundControls += "Edit " + id + " parent " + parent + "; ";
        }
        if (name == "Button") {
          var button = new StringBuilder(128);
          if (confirmation) ReadMessage(child, 13, (IntPtr)button.Capacity, button);
          string caption = button.ToString().Replace("&", "").Trim();
          if (confirmation ? caption == "确定" || caption == "OK" : id == 1) {
            result[2] = child;
            ConfirmCaption = caption;
          }
          FoundControls += "Button " + id + " " + caption + "; ";
        }
        return true;
      }, IntPtr.Zero);
      if (result[1] == IntPtr.Zero && edits.Count == 1) result[1] = edits[0];
      return false;
    }, IntPtr.Zero);
    return result;
  }
}
'@
if ($env:WORKBENCH_E2E_MODE -eq 'resize') { [void] [WorkbenchDialogNative]::SetProcessDpiAwarenessContext([IntPtr](-4)) }
for ($attempt = 0; $attempt -lt 80; $attempt++) {
  $dialog, $fileHandle, $buttonHandle = [WorkbenchDialogNative]::Find([int]$env:WORKBENCH_E2E_PID, $env:WORKBENCH_E2E_DIALOG)
  if ($dialog -ne [IntPtr]::Zero -and $env:WORKBENCH_E2E_MODE -in 'close','resize') { break }
  if ($buttonHandle -ne [IntPtr]::Zero -and $env:WORKBENCH_E2E_MODE -eq 'confirm') { break }
  if ($fileHandle -ne [IntPtr]::Zero -and $buttonHandle -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}
if ($dialog -eq [IntPtr]::Zero) { throw "Native dialog not found: $env:WORKBENCH_E2E_DIALOG. Windows: $([WorkbenchDialogNative]::FoundWindows)" }
if ($env:WORKBENCH_E2E_MODE -eq 'resize') {
  $width, $height = $env:WORKBENCH_E2E_SIZE -split 'x'
  $scale = [WorkbenchDialogNative]::GetDpiForWindow($dialog) / 96
  $bounds = New-Object WorkbenchDialogNative+Bounds
  # 保留窗口的位置和层级，按目标窗口的 DPI 换算尺寸。
  if (-not [WorkbenchDialogNative]::SetWindowPos($dialog, [IntPtr]::Zero, 0, 0, [int]($width * $scale), [int]($height * $scale), 22) -or
      -not [WorkbenchDialogNative]::GetWindowRect($dialog, [ref]$bounds)) { throw 'Window could not be resized' }
  [pscustomobject]@{ width = ($bounds.Right - $bounds.Left) / $scale; height = ($bounds.Bottom - $bounds.Top) / $scale } | ConvertTo-Json -Compress
  exit 0
}
if ($env:WORKBENCH_E2E_MODE -eq 'close') {
  # 按进程和标题关闭写作窗口，避免系统文件对话框返回后误选窗口句柄。
  if (-not [WorkbenchDialogNative]::PostMessage($dialog, 16, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Native window close could not be sent' }
  exit 0
}
if ($buttonHandle -eq [IntPtr]::Zero) { throw "Native confirmation button: $([WorkbenchDialogNative]::FoundControls)" }
if ($env:WORKBENCH_E2E_MODE -eq 'file') {
  if ($fileHandle -eq [IntPtr]::Zero) { throw "Native file controls: $([WorkbenchDialogNative]::FoundControls)" }
  Start-Sleep -Milliseconds 300
  if ([WorkbenchDialogNative]::SendMessage($fileHandle, 12, [IntPtr]::Zero, $env:WORKBENCH_E2E_FILE) -eq [IntPtr]::Zero) {
    throw 'Native file entry rejected the path'
  }
}
# 控件的确定通知不依赖对话框当时是否拥有前台焦点。
if ($env:WORKBENCH_E2E_MODE -eq 'confirm') {
  if (-not [WorkbenchDialogNative]::PostMessage($buttonHandle, 245, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Native confirmation could not be clicked' }
} elseif (-not [WorkbenchDialogNative]::PostMessage($dialog, 273, [IntPtr]1, $buttonHandle)) { throw 'Native file confirmation could not be sent' }
for ($attempt = 0; $attempt -lt 30 -and [WorkbenchDialogNative]::IsWindow($dialog); $attempt++) { Start-Sleep -Milliseconds 100 }
if ([WorkbenchDialogNative]::IsWindow($dialog)) { throw 'Native file dialog did not close after confirmation' }
if ($env:WORKBENCH_E2E_MODE -eq 'confirm') {
  [pscustomobject]@{ window = [WorkbenchDialogNative]::FoundTitle; confirmation = [WorkbenchDialogNative]::ConfirmCaption } | ConvertTo-Json -Compress
} else {
  [pscustomobject]@{ window = [WorkbenchDialogNative]::FoundTitle; confirmedControlId = 1; file = $env:WORKBENCH_E2E_FILE } | ConvertTo-Json -Compress
}
`, 'utf16le').toString('base64')

async function nativeWindow(pid, mode, name = '', file = '', size = '') {
  try {
    const { stdout } = await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', nativeScript], {
      env: { ...process.env, WORKBENCH_E2E_PID: String(pid), WORKBENCH_E2E_MODE: mode, WORKBENCH_E2E_DIALOG: name,
        WORKBENCH_E2E_FILE: file, WORKBENCH_E2E_SIZE: size },
      timeout: 15_000,
      windowsHide: true,
    })
    if (mode === 'resize') return JSON.parse(stdout.trim())
    if (mode !== 'close') console.log(JSON.stringify({ event: file ? '使用系统文件对话框' : '使用系统确认对话框', ...JSON.parse(stdout.trim()) }))
  } catch (error) {
    const detail = error.stderr?.replace(/^#< CLIXML\s*/u, '').trim()
    throw new Error(`Windows 操作 ${mode}「${name}」未完成：${detail || error.code || error.message}`)
  }
}

export function nativeFile(pid, name, file) {
  assert.ok(file)
  return nativeWindow(pid, 'file', name, file)
}

export function nativeConfirm(pid) {
  return nativeWindow(pid, 'confirm')
}

export function nativeResize(pid, name, width, height) {
  return nativeWindow(pid, 'resize', name, '', `${width}x${height}`)
}

async function connect(dataDir, evidence, startupError) {
  const debugFile = path.join(dataDir, 'DevToolsActivePort')
  let page
  // 新机器第一次启动便携包时，系统检查可执行文件和初始化 Chromium 需要更多时间。
  const deadline = Date.now() + 60_000
  while (!page && Date.now() < deadline) {
    const error = startupError()
    if (error) throw new Error(error)
    try {
      const [port] = (await readFile(debugFile, 'utf8')).trim().split(/\r?\n/u)
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) })
      page = (await response.json()).find(({ title, type }) => title === '网文创作工作台' && type === 'page')
    } catch {
      // 进程创建调试端口与写作窗口后再连接。
    }
    if (!page) await delay(100)
  }
  assert.ok(page, '未找到写作窗口')
  assert.match(page.url, /^file:.*app\.asar.*index\.html/u)
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open')
  let sequence = 0
  const replies = new Map()
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    replies.get(id)?.(error, result)
  })
  const send = (method, params = {}) => {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        replies.delete(id)
        reject(new Error(`调试命令超时：${method}`))
      }, 8_000)
      replies.set(id, (error, result) => {
        clearTimeout(timer)
        replies.delete(id)
        if (error) reject(new Error(JSON.stringify(error)))
        else resolve(result)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  const until = async (expression) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate(expression)) return
      await delay(75)
    }
    assert.fail(`等待超时：${expression}\n${await evaluate('document.body.innerText')}`)
  }
  const clickText = (label, scope = 'button') => evaluate(`
    [...document.querySelectorAll(${JSON.stringify(scope)})]
      .find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()
  `)
  const fill = async (selector, value) => {
    await evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      field.focus();
      field.select();
    })()`)
    await send('Input.insertText', { text: value })
  }
  const screenshot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path.join(evidence, name + '.png'), Buffer.from(data, 'base64'))
  }
  return { socket, page, send, evaluate, until, clickText, fill, screenshot }
}

export async function launch({ exe, dataDir, evidence, launchFlags }, phase, exercise, finish = (_ui, close) => close()) {
  await rm(path.join(dataDir, 'DevToolsActivePort'), { force: true })
  const child = spawn(exe, ['--remote-debugging-port=0', ...launchFlags], {
    cwd: path.dirname(exe),
    env: { ...process.env, WORKBENCH_DEV_DATA_DIR: dataDir },
  })
  const ended = once(child, 'close')
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  let ui
  try {
    ui = await connect(dataDir, evidence, () => stderr.includes('[启动失败]') ? stderr : '')
    console.log(JSON.stringify({ event: phase, page: ui.page.url, pid: child.pid, launchFlags }))
    const close = () => nativeWindow(child.pid, 'close', ui.page.title)
    await exercise(ui, child.pid, close)
    await finish(ui, close)
    const exit = await Promise.race([ended, delay(12_000, 'timeout', { ref: false })])
    assert.deepEqual(exit, [0, null])
    console.log(JSON.stringify({ event: '应用正常退出', phase, exit: exit[0] }))
  } finally {
    ui?.socket.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await ended
    await writeFile(path.join(evidence, phase + '.stdout.log'), stdout, 'utf8')
    await writeFile(path.join(evidence, phase + '.stderr.log'), stderr, 'utf8')
  }
}
