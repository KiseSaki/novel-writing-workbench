import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { proofSpeechLimit } from '../shared/proof-voice'

const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Speech',
  '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  'try {',
  '  $voice = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq "zh" } |',
  '    Sort-Object { $_.VoiceInfo.Culture.Name -ne "zh-CN" } | Select-Object -First 1',
  '  $inputLine = [Console]::ReadLine()',
  '  if ($inputLine -eq "?") { [Console]::Write([int]($null -ne $voice)); return }',
  '  if ($null -eq $voice) { exit 2 }',
  '  $synth.SelectVoice($voice.VoiceInfo.Name)',
  '  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($inputLine))',
  '  $stream = New-Object System.IO.MemoryStream',
  '  try {',
  '    $synth.SetOutputToWaveStream($stream)',
  '    $synth.Speak($text)',
  '    $synth.SetOutputToNull()',
  '    [Console]::Write([Convert]::ToBase64String($stream.ToArray()))',
  '  } finally { $stream.Dispose() }',
  '} finally { $synth.Dispose() }',
].join('\n')

let speaking: ChildProcess | undefined

function run(line: string, synthesis = false): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('')
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 45_000, maxBuffer: 24 * 1024 * 1024 },
      (error, stdout) => {
        if (speaking === child) speaking = undefined
        if (error) reject(new Error('系统中文语音暂时无法合成。'))
        else resolve(stdout.trim())
      })
    if (synthesis) speaking = child
    child.stdin?.on('error', () => {})
    // 正文只通过子进程标准输入传递。
    child.stdin?.end(line + '\n')
  })
}

function stop() {
  speaking?.kill()
  speaking = undefined
}

export async function windowsProofVoice(operation: unknown, text: unknown) {
  if (operation === 'available') return run('?').then((value) => value === '1', () => false)
  if (operation === 'stop') return stop()
  if (operation !== 'synthesize' || typeof text !== 'string' || !text.trim() || text.length > proofSpeechLimit ||
    text.includes('\0') || !text.isWellFormed()) throw new Error('无法朗读这一段。')
  stop()
  return run(Buffer.from(text, 'utf8').toString('base64'), true)
}
