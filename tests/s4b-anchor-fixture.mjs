export const quote = '等沈先生回来，这盏灯才有人收。'
export const replacement = '沈先生已经回来了，灯由阿禾收。'
const tail = Array.from({ length: 34 }, (_, i) => `渡船在雨里又等了一会儿。岸边的灯尚未熄灭。〔${i + 1}〕`).join('\n\n')
export const before = `新序。\n${quote}\n\n${tail}`
export const originalStart = before.indexOf(quote)
const localContext = before.slice(Math.max(0, originalStart - 32), originalStart + quote.length + 32)
export const after = `${before.replace(quote, replacement)}\n\n异处照抄：\n${localContext}\n这是后文的新段落。`
export const copyStart = after.indexOf(quote)
export const copiedTail = `${before.replace(quote, replacement)}\n\n异处照抄：\n${before}`

export function shortMarkerCopy(marker = '【转入北仓】') {
  const opening = '卷首记下了南北两岸的位置。\n'
  const revised = '这时沈先生已经带灯过岸，他坐下来写信。'
  const passage = `三更的石阶。\n${quote}\n青灯熄前，船家把缆绳交给了巡夜人。\n${marker}\n`
  const previous = opening + passage
  const current = `${opening}${revised}\n${marker}\n异处照抄：\n${passage}`
  return { previous, current, revised, start: previous.indexOf(quote), copyStart: current.indexOf(quote) }
}

const left = '北仓先点过灯。岸边只有一艘渡船。'
const right = '白帆清点齐整。隘口已经落锁了。'
const interior = left + quote + right
const head = '前插另一份潮记。\n'
const tailEdit = '\n末尾补记一声钟。'
const boundary = `${left}A号标志${right}`
const distantLeft = '海防图由旧司寄来，西线水尺须在退潮前复测。过了石屋后，灯夫向领航员逐条交代。'
const distantRight = '靠岸后，海图仍由北塔值守员收存。巡堤的人沿青石路复查每段裂缝，然后才回望海面。'
const distant = distantLeft + '甲亭有一块不同的长铭文，专门记载每艘船原来用过的船签与各自不同的归程；' +
  quote + '紧接着的那段斑驳的纸也由抄写员折好，专门核对两册航行记录里彼此不同的年月。' + distantRight
const rewrittenDistant = distantLeft + '旧条目全部改写成新话。' + distantRight
const fixture = (name, previous, current, selected = quote, expected = -1) => ({
  name, previous, current, start: previous.indexOf(selected), end: previous.indexOf(selected) + selected.length, expected,
})

export const characterAnchorCases = [
  fixture('首轮局部照抄', before, after),
  fixture('第二轮完整同尾照抄', before, copiedTail),
  ...['', '节', '【北】', '【转入北仓】', '旧仓分节记号在此，原封照录后清点第二遍'].flatMap((marker) => {
    const { previous, current } = shortMarkerCopy(marker)
    return [
      fixture(`第三轮章内照抄 · ${marker || '无标记'}`, previous, current),
      fixture(`第三轮章内前镜像 · ${marker || '无标记'}`, previous, current.split('\n异处照抄：\n').reverse().join('\n异处照抄：\n')),
    ]
  }),
  fixture('章首完整同头镜像', before, `${before}\n异处照抄：\n${before.replace(quote, replacement)}`),
  fixture('短稿完全改掉原句后复制整章', interior, `${interior.replace(quote, '另收一盏破灯。')}\n异处：${interior}`),
  fixture('短稿同头镜像', interior, `${interior}\n异处：${interior.replace(quote, '另收一盏破灯。')}`),
  fixture('两侧近邻俱被改写后复制到章末，远处支持重复', distant, rewrittenDistant + tailEdit + distant),
  fixture('两侧近邻俱被改写后复制到章首，远处支持重复', distant, distant + head + rewrittenDistant),
  fixture('只重复左支持段', interior, left + head + interior),
  fixture('只重复右支持段', interior, interior + tailEdit + right),
  fixture('重复原句', interior, interior + tailEdit + quote),
  fixture('编辑边界两种对齐跨进选区', boundary, boundary.replace('A号', 'AA号'), 'A号标志'),
  fixture('改写紧贴引文的支持段', interior, left + quote + right.replace('白帆', '红帆')),
  fixture('章内前插，较短稿可由删除中段重建', interior, left + head + quote + right),
  fixture('两端同时添加，即使原稿整体连续也没有唯一章边', interior, head + interior + tailEdit),
  fixture('内嵌原句真实前插', before, head + before, quote, head.length + originalStart),
  fixture('前插后还原原稿', head + before, before, quote, originalStart),
  fixture('内嵌原句真实后续', before, before + tailEdit, quote, originalStart),
  fixture('章首有两段独立支持', quote + tail, head + quote + tail, quote, head.length),
  fixture('章尾有两段独立支持', tail + quote, tail + quote + tailEdit + '终', quote, tail.length),
  fixture('章尾保留全稿并新增分隔符', tail + quote, tail + quote + tailEdit, quote, tail.length),
  fixture('短稿仍可按全篇原版核对', quote + '一小段', head + quote + '一小段', quote, head.length),
  fixture('相同正文允许原有多处同文', interior + quote, interior + quote, quote, left.length),
  fixture('补充字符与 UTF-16 边界', `甲🛶${left}🦢${right}`, `${head}甲🛶${left}🦢${right}`, '🦢', head.length + 3 + left.length),
]
