import { createWorker, OEM, PSM } from 'tesseract.js'
import workerAsset from 'tesseract.js/dist/worker.min.js?url&inline'
import coreAsset from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url&inline'
import chinese from '@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz?url&inline'
import english from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url&inline'

const asset = async (url: string) => (await fetch(url)).arrayBuffer()
const hanSpace = /(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu
const clean = (text: string) => text.replace(hanSpace, '').replace(/ *([：:]) */gu, '$1')

function imageLines(tsv: string) {
  const lines: { top: number; height: number; words: { left: number; width: number; text: string }[] }[] = []
  for (const raw of tsv.split('\n')) {
    const [level, , , , , , x, y, width, height, , text] = raw.split('\t')
    if (level !== '5' || !text?.trim()) continue
    const left = Number(x), top = Number(y), w = Number(width), h = Number(height)
    let line = lines.find((entry) => Math.abs(entry.top + entry.height / 2 - top - h / 2) < Math.max(entry.height, h) * 0.47)
    if (!line) { line = { top, height: h, words: [] }; lines.push(line) }
    line.words.push({ left, width: w, text })
  }
  return lines.sort((a, b) => a.top - b.top).map((line) => {
    let previous = 0
    return clean(line.words.sort((a, b) => a.left - b.left).map(({ left, width, text }, index) => {
      const gap = left - previous
      previous = left + width
      return (index ? gap > line.height * 1.15 ? '\t' : ' ' : '') + text
    }).join(''))
  }).join('\n')
}

export async function recognizeRecordImage(file: File, mode: 'feedback' | 'ledger', signal: AbortSignal) {
  const image = await createImageBitmap(file)
  let png: Blob
  try {
    const factor = Math.min(1, 3200 / Math.max(image.width, image.height), Math.sqrt(6_000_000 / (image.width * image.height)))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.width * factor))
    canvas.height = Math.max(1, Math.round(image.height * factor))
    const context = canvas.getContext('2d', { alpha: false })!
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    png = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) =>
      result ? resolve(result) : reject(new Error('无法读取截图。')), 'image/png'))
  } finally { image.close() }
  signal.throwIfAborted()
  const [workerBytes, coreBytes] = await Promise.all([asset(workerAsset), asset(coreAsset)])
  // Tesseract 7 初始化需要语言名称。识别线程把这两个模型请求映射到安装包内的数据。
  const langPath = 'https://local.workbench.invalid/ocr'
  const models = JSON.stringify({ [langPath + '/chi_sim.traineddata.gz']: chinese, [langPath + '/eng.traineddata.gz']: english })
  const localModels = '(()=>{const models=' + models + ';const read=self.fetch.bind(self);' +
    'self.fetch=(input,init)=>{const url=String(input);return Object.hasOwn(models,url)?read(models[url],init):' +
    '(/^(?:blob|data):/.test(url)?read(input,init):Promise.reject(new Error("本机识别只读取安装包内的模型。")));};})();\n'
  const workerPath = URL.createObjectURL(new Blob([localModels, workerBytes], { type: 'text/javascript' }))
  const corePath = URL.createObjectURL(new Blob([coreBytes], { type: 'text/javascript' }))
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined
  let expired = false
  let fail = (_error: unknown) => {}
  const failed = new Promise<never>((_resolve, reject) => { fail = reject })
  const cancel = () => { expired = true; fail(new Error('截图识别已取消或超时。')) }
  const timeout = setTimeout(cancel, 50_000)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const creating = createWorker('chi_sim+eng', OEM.LSTM_ONLY, {
      workerPath, corePath: corePath + '#js', langPath, workerBlobURL: false, cacheMethod: 'none',
      errorHandler: () => fail(new Error('本机截图识别未能完成，请重新选择清晰的截图。')),
    })
    // 首次初始化尚未返回句柄时取消，稍后取得的句柄也必须释放。
    creating.then((value) => { if (expired) void value.terminate() }).catch(() => {})
    worker = await Promise.race([creating, failed])
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, preserve_interword_spaces: '1' })
    const { data } = await Promise.race([worker.recognize(png, {}, { text: true, tsv: true }), failed])
    const text = mode === 'ledger' ? imageLines(data.tsv ?? '') || clean(data.text) : clean(data.text)
    if (!text.trim()) throw new Error('截图中没有可辨认的文字。')
    return text.trim()
  } finally {
    signal.removeEventListener('abort', cancel)
    clearTimeout(timeout)
    if (worker) await worker.terminate()
    URL.revokeObjectURL(workerPath)
    URL.revokeObjectURL(corePath)
  }
}
