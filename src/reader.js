// Offline graph reading. No model, node or tensor name is used as a semantic hint.
export function readNetwork(model, report) {
  const { nodes, outputs } = model,
    { dims, byType } = report
  const pos = new Map(),
    source = new Map(),
    users = new Map(),
    fixed = new Set(Object.keys(model.initializers || {}))
  const args = (n) => n?.inputs || [],
    y = (n) => n?.outputs?.[0],
    parent = (n) => source.get(args(n)[0])
  const shape = (x) => dims.get(x) || [],
    shapeText = (x) =>
      shape(x)
        .map((v) => v ?? '?')
        .join(' × ')
  const unique = (xs) => [...new Set(xs)]
  const matches = (k) => byType.get(k) || []
  const count = (k) => matches(k).length
  const ends = new Set(outputs)
  nodes.forEach((n, i) => {
    pos.set(n, i)
    n.outputs.forEach((t) => {
      source.set(t, n)
      if (n.op === 'Constant' || (n.op === 'Identity' && fixed.has(n.allInputs?.[0]))) fixed.add(t)
    })
    for (const x of args(n)) {
      if (!users.has(x)) users.set(x, new Set())
      users.get(x).add(n)
    }
  })
  const data = (n) => args(n).filter((x) => x && !fixed.has(x))
  const live = new Set(),
    pending = outputs.slice()
  while (pending.length) {
    const n = source.get(pending.pop())
    if (n && !live.has(n)) {
      live.add(n)
      pending.push(...args(n))
    }
  }
  const active = nodes.filter((n) => live.has(n))
  const conv = active.filter((n) => n.op === 'Conv')
  const linear = (n) => ['Gemm', 'MatMul'].includes(n.op)
  const kernel = (n) => n.attrs?.kernel_shape || n.weightShape?.slice(2) || []
  const rank = kernel(conv[0] || {}).length
  // Require a common source for two slices, cos/sin of the exact same
  // second slice, and actual graph outputs. No sample rate or input units inferred.
  function spectral() {
    const out = outputs.map((x) => source.get(x)).filter(Boolean)
    for (const cos of out.filter((n) => n.op === 'Cos')) {
      const sin = out.find((n) => n.op === 'Sin' && args(n)[0] === args(cos)[0])
      const phase = parent(cos)
      if (!sin || phase?.op !== 'Slice') continue
      for (const mag of out) {
        const exp = mag.op === 'Clip' ? parent(mag) : mag,
          amp = parent(exp)
        if (exp?.op === 'Exp' && amp?.op === 'Slice' && amp !== phase && args(amp)[0] === args(phase)[0])
          return { mag, exp, amp, cos, sin, phase }
      }
    }
  }
  const spec = spectral()
  const classification =
    outputs.length === 1 && source.get(outputs[0])?.op === 'Softmax' && shape(outputs[0]).length === 2
  let purpose
  if (spec)
    purpose = {
      title: '可能用于频谱幅相预测',
      confidence: '用途推测',
      description:
        '同一特征切成两路，一路取指数，另一路计算余弦和正弦。这与频谱重建的幅相表示相符。输入单位和采样率无法从图中确定。',
    }
  else if (classification)
    purpose = {
      title: '可能用于分类或候选打分',
      confidence: '用途推测',
      description:
        '末端 Softmax 把分数沿指定轴归一化，输出二维张量。类别含义和归一化轴的业务含义需结合输入约定。',
    }
  else {
    const type = count('Transformer Block')
      ? 'Transformer 式特征变换'
      : count('Attention')
        ? '注意力加权'
        : count('ConvNeXt')
          ? 'ConvNeXt 式特征提取'
          : rank
            ? ['', '一维卷积特征提取', '二维卷积特征提取', '三维卷积特征提取'][rank] || '卷积特征提取'
            : count('FFN')
              ? '前馈特征变换'
              : count('Linear')
                ? '线性投影'
                : count('Residual')
                  ? '残差变换'
                  : '张量计算'
    const explain = count('Attention')
      ? '注意力按分数给不同位置的特征分配权重。'
      : rank
        ? '卷积核沿 ' + rank + ' 个维度滑动，聚合局部信息。'
        : count('Linear')
          ? '固定权重对输入特征做线性组合。'
          : '按张量依赖追踪输入到输出的变化。'
    purpose = { title: type, confidence: '结构特征', description: explain + '仅凭计算图无法确认具体任务。' }
  }

  const insights = []
  function note(title, description, list, output = y(list.at(-1))) {
    if (list.length && output) insights.push({ title, description, nodes: list, output })
  }
  if (spec)
    note(
      '幅相双分支候选',
      '两个 Slice 读取同一张量。Exp 生成非负值，Cos 与 Sin 使用相同的角度输入。三个结果均通向模型输出。',
      unique([spec.amp, spec.phase, spec.exp, spec.mag, spec.cos, spec.sin]),
      y(spec.mag)
    )
  const motifs = {
    'Transformer Block': '注意力和前馈变换先后处理特征，两条残差路径分别保留各自的输入。',
    ConvNeXt: '逐通道卷积提取局部信息，经归一化、通道扩张和投影，再与原输入相加。',
    Attention: '注意力根据分数给不同位置的特征分配权重，再聚合为新的表示。',
    FFN: '两次线性变换之间有激活函数，先扩张特征再恢复宽度。',
    Residual: '输入沿捷径直达 Add，同时通过变换分支。相加后保留原信号，并叠加分支的变化。',
  }
  const labels = {
    FFN: '前馈扩张',
    Residual: '残差相加',
    Attention: '注意力加权',
    'Transformer Block': 'Transformer 块',
    ConvNeXt: 'ConvNeXt 块',
  }
  for (const [k, desc] of Object.entries(motifs)) {
    const group = matches(k),
      f = group[0]
    if (!f) continue
    note(
      labels[k] + (group.some((t) => t.confidence === '候选') ? '候选' : '') + ' × ' + group.length,
      desc + '首处依据为' + f.evidence.join('，') + '。',
      f.nodes,
      f.output
    )
  }
  const depth = conv.filter((n) => n.attrs?.group > 1 && n.weightShape?.[1] === 1)
  if (depth.length) {
    const n = depth[0]
    note(
      '逐通道卷积 × ' + depth.length,
      '首处使用 ' +
        n.attrs.group +
        ' 组、大小为 ' +
        kernel(n).join(' × ') +
        ' 的卷积核。每组只读取一个输入通道，独立提取局部特征。',
      [n]
    )
  }
  for (const sign of [-1, 1]) {
    const resized = active.filter((n) => {
      if (
        ![
          'Conv',
          'ConvTranspose',
          'Resize',
          'MaxPool',
          'AveragePool',
          'GlobalAveragePool',
          'GlobalMaxPool',
        ].includes(n.op)
      )
        return false
      const a = shape(args(n)[0]),
        b = shape(y(n))
      return (
        a.length >= 3 &&
        a.length === b.length &&
        a
          .slice(2)
          .some(
            (d, i) => Number.isInteger(d) && Number.isInteger(b[i + 2]) && Math.sign(b[i + 2] - d) === sign
          )
      )
    })
    if (resized.length) {
      const n = resized[0]
      note(
        (sign > 0 ? '空间或序列轴增大' : '空间或序列轴缩小') + ' × ' + resized.length,
        '首处 ' + n.op + ' 将 ' + shapeText(args(n)[0]) + ' 变为 ' + shapeText(y(n)) + '。',
        [n]
      )
    }
  }
  const merges = active.filter((n) => n.op === 'Concat' && data(n).length > 1)
  if (merges.length) {
    const n = merges[0]
    note(
      '多路拼接 × ' + merges.length,
      '首处沿轴 ' + n.attrs?.axis + ' 拼接 ' + args(n).length + ' 个张量，保留各路的元素顺序。',
      [n]
    )
  }
  const split = active.find(
    (n) =>
      n.op === 'Split' ||
      (n.op !== 'Constant' &&
        n.outputs.some(
          (t) => [...(users.get(t) || [])].filter((c) => live.has(c) && c.op !== 'Shape').length > 1
        ))
  )
  if (split) {
    const t = split.outputs.find((x) => (users.get(x)?.size || 0) > 1) || y(split)
    const children = [...(users.get(t) || [])].filter((c) => live.has(c))
    note(
      '数据分流',
      split.op === 'Split'
        ? 'Split 把输入切成 ' + split.outputs.length + ' 份，分别送往后续路径。'
        : '同一张量被 ' +
            children.length +
            ' 个算子读取，包括 ' +
            unique(children.map((c) => c.op))
              .slice(0, 4)
              .join('、') +
            '。',
      [split],
      t
    )
  }
  const hotspot = report.top?.('macs')?.[0]
  if (hotspot && report.total.macs)
    note(
      '计算热点 · ' + hotspot.n.op,
      '该算子占已估算乘加量的 ' +
        ((100 * hotspot.macs) / report.total.macs).toFixed(1) +
        '%。实际耗时还受内存访问和运行时优化影响。',
      [hotspot.n]
    )

  // Prefer contiguous motif spans. A topological partition never claims two
  // adjacent stages are connected unless a real tensor crosses that boundary.
  const spans = new Map()
  for (const f of report.findings) {
    if (
      !Object.hasOwn(motifs, f.type) ||
      (f.type === 'Residual' && f.nodes.some((n) => ['Concat', 'Split'].includes(n.op)))
    )
      continue
    const i = pos.get(f.nodes[0]),
      end = pos.get(f.nodes.at(-1))
    if (end > i && !spans.has(i)) spans.set(i, { end, k: f.type })
  }
  const major = new Set([
    'Conv',
    'ConvTranspose',
    'MatMul',
    'Gemm',
    'MaxPool',
    'AveragePool',
    'GlobalAveragePool',
    'GlobalMaxPool',
    'Concat',
    'Split',
    'Softmax',
    'Resize',
    'LSTM',
    'GRU',
    'RNN',
    'Gather',
    'Attention',
    'MultiHeadAttention',
  ])
  const groups = []
  let g
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i],
      span = spans.get(i)
    const special =
      spec &&
      (n.op === 'Shape' && args(n)[0] === args(spec.amp)[0]
        ? 'partition'
        : n === spec.exp
          ? 'amp'
          : n === spec.cos || n === spec.sin
            ? 'angle'
            : null)
    const k = special || span?.k
    const begin =
      (major.has(n.op) && !(n.op === 'Gather' && g?.k === 'partition')) ||
      k ||
      g?.motif ||
      (n.op === 'Add' && data(n).length > 1)
    if (!g || (begin && g.main && !(g.k === 'angle' && k === 'angle'))) {
      g = { start: i, k, main: false, motif: !!span, repeat: 1 }
      groups.push(g)
    }
    if (k) {
      g.k = k
      g.motif = !!span
    }
    if (begin || !['Constant', 'Identity', 'Shape'].includes(n.op)) g.main = true
    g.end = span?.end ?? i
    i = g.end
    const prev = groups.at(-2)
    if (span && prev?.k === k && prev.motif && data(n).some((x) => source.get(x) === nodes[prev.end])) {
      prev.end = i
      prev.repeat++
      groups.pop()
      g = prev
    }
  }
  // Bound the initial reading effort; preserve motif and output boundaries
  // preferentially when joining neighboring small stages.
  while (groups.length > 10) {
    let best = Infinity,
      index = 0
    for (let i = 0; i < groups.length - 1; i++) {
      const a = groups[i],
        b = groups[i + 1]
      const cost =
        b.end -
        a.start +
        1 +
        (nodes[b.start].op === 'Softmax' || nodes[b.start].op === 'Concat' || nodes[a.start].op === 'Concat'
          ? 80
          : 0) +
        (nodes[b.start].op === 'Add' ? 15 : 0) +
        (nodes[b.start].op === 'GlobalAveragePool' ? -3 : 0) +
        (a.k || b.k ? 32 : 0) +
        (a.k && b.k ? 64 : 0) +
        (nodes[a.end].outputs.some((t) => ends.has(t)) ? 128 : 0)
      if (cost < best) {
        index = i
        best = cost
      }
    }
    const a = groups[index],
      b = groups[index + 1]
    a.end = b.end
    if (!a.k && b.k) {
      a.k = b.k
      a.repeat = b.repeat
    } else if (a.k && b.k === a.k) a.repeat += b.repeat
    groups.splice(index + 1, 1)
  }
  const opNotes = {
    Conv: ['卷积提取特征', '卷积核在输入上滑动，聚合每个局部窗口的特征。'],
    ConvTranspose: ['转置卷积', '将输入位置的贡献按卷积核分布到输出。'],
    MaxPool: ['最大池化', '每个窗口保留最大响应。'],
    AveragePool: ['平均池化', '每个窗口取平均值。'],
    GlobalAveragePool: ['全局平均池化', '对每个通道的所有空间位置取平均。'],
    Concat: ['拼接多路特征', '沿指定轴首尾拼接各输入。'],
    Split: ['分路处理', '沿指定轴切开张量。'],
    Softmax: ['分数归一化', '将分数转换为沿指定轴求和为 1 的权重。'],
    Gather: ['按索引读取', '从指定轴上取出索引对应的元素或切片。'],
    Reshape: ['重排形状', '保留展平后的元素顺序并改变形状。'],
    Transpose: ['调整轴顺序', '通过置换维度改变元素坐标。'],
    LayerNormalization: ['特征归一化', '在指定维度上规范化特征的均值和方差。'],
    Add: ['逐元素相加', '逐元素相加，必要时按广播规则对齐维度。'],
    Mul: ['逐元素相乘', '逐元素相乘，必要时按广播规则对齐维度。'],
    Relu: ['非线性激活', '保留正值，将负值置零。'],
    Resize: ['调整分辨率', '根据指定尺寸或比例重采样。'],
  }
  // A cumulative distribution followed by comparison and reduction can
  // delimit repeated decoding runs. Match the data dependency, not positions.
  const sampling = []
  for (const n of active) {
    if (n.op !== 'CumSum' || parent(n)?.op !== 'Softmax') continue
    const cmp = [...(users.get(y(n)) || [])].find((c) =>
      ['Less', 'LessOrEqual', 'Greater', 'GreaterOrEqual'].includes(c.op)
    )
    if (!cmp) continue
    const cast = [...(users.get(y(cmp)) || [])].find((c) => c.op === 'Cast')
    const sum = [...(users.get(y(cast)) || [])].find((c) => c.op === 'ReduceSum')
    if (sum) sampling.push({ first: parent(n), last: sum, chain: [parent(n), n, cmp, cast, sum] })
  }
  if (sampling.length) {
    note(
      '累积分布采样候选 × ' + sampling.length,
      'Softmax 给出权重，CumSum 逐项累加。与阈值比较并求和，可得到离散索引。',
      sampling[0].chain
    )
    const blocks = matches('Transformer Block')
    const parts = []
    let start = 0
    for (const step of sampling) {
      const end = pos.get(step.first)
      const current = blocks.filter((f) => pos.get(f.nodes[0]) >= start && pos.get(f.nodes.at(-1)) < end)
      if (!current.length) break
      const begin = pos.get(current[0].nodes[0])
      if (start < begin) parts.push({ start, end: begin - 1, k: start ? 'sample' : 'entry' })
      parts.push({ start: begin, end: end - 1, k: 'Transformer Block', repeat: current.length })
      start = end
    }
    if (parts.length === 2 * sampling.length && parts.length <= 8) {
      const tail = nodes.findIndex((n, i) => i >= start && n.outputs.some((t) => ends.has(t)))
      if (tail >= start && tail < nodes.length - 1) {
        parts.push({ start, end: tail, k: 'sample' }, { start: tail + 1, end: nodes.length - 1, k: 'exit' })
        groups.splice(0, groups.length, ...parts)
      }
    }
  }
  // Match actual input preprocessing, including reciprocal scales in either Mul slot.
  const graphInputs = new Set(model.inputs.map((t) => t.name))
  function inputNormalization(list) {
    const ops = list.filter((n) => !n.outputs.every((x) => fixed.has(x)))
    if (ops.length !== 2) return false
    const [sub, scale] = ops
    if (sub.op !== 'Sub' || !graphInputs.has(sub.allInputs[0]) || !fixed.has(sub.allInputs[1])) return false
    const centered = y(sub),
      [a, b] = scale.allInputs
    if (ends.has(centered) || users.get(centered)?.size !== 1) return false
    return (
      ((scale.op === 'Div' || scale.op === 'Mul') && a === centered && fixed.has(b)) ||
      (scale.op === 'Mul' && b === centered && fixed.has(a))
    )
  }
  const owner = new Map(),
    stages = []
  for (const [i, part] of groups.entries()) {
    const list = nodes.slice(part.start, part.end + 1),
      local = new Set(list)
    const inputs = unique(list.flatMap(data).filter((t) => !local.has(source.get(t))))
    const outs = list
      .flatMap((n) => n.outputs)
      .filter((t) => ends.has(t) || [...(users.get(t) || [])].some((c) => !local.has(c)))
    const output =
      outs.find((t) => ends.has(t)) ||
      outs.filter((t) => !fixed.has(t)).at(-1) ||
      outs.at(-1) ||
      y(list.at(-1))
    const from = unique(inputs.map((t) => owner.get(t)).filter(Number.isInteger))
    for (const t of outs) owner.set(t, i)
    const key =
      list.find((n) => major.has(n.op)) ||
      list.find((n) => !['Constant', 'Identity'].includes(n.op)) ||
      list[0]
    const k = part.k
    let title, description
    const normalization = inputNormalization(list)
    if (normalization) {
      title = '输入归一化（Normalization）'
      description =
        '输入先减去固定偏移量，再' +
        (list.some((n) => n.op === 'Div') ? '除以固定尺度' : '乘以固定缩放系数') +
        '。'
    } else if (k === 'entry') {
      title = '输入特征准备'
      description = '将原始输入变换为首组注意力模块使用的特征。'
    } else if (k === 'sample') {
      title = '累积分布采样候选'
      description = '沿分数轴累加归一化权重，再比较阈值、统计满足条件的项数。'
    } else if (k === 'exit') {
      title = '最终输出变换'
      description = '检查末端算子如何把中间表示变换成模型输出。'
    } else if (k === 'partition') {
      title = '切分两路特征'
      description = '先读取形状计算切分位置，再用两个 Slice 提取同一张量的不同区段。'
    } else if (k === 'amp') {
      title = '幅度分支候选'
      description =
        '对第一路取指数，使结果非负。' + (spec.mag !== spec.exp ? 'Clip 进一步限制数值范围。' : '')
    } else if (k === 'angle') {
      title = '相位分支候选'
      description = '另一路分别取余弦和正弦，得到相同角度的两个分量。'
    } else if (k) {
      title =
        labels[k] +
        (matches(k).some((f) => f.confidence === '候选') ? '候选' : '') +
        (part.repeat > 1 ? ' × ' + part.repeat : '')
      description = motifs[k]
    } else if (linear(key)) {
      title = '矩阵投影'
      description =
        '用矩阵乘法组合特征。' + (list.some((n) => n.op === 'Slice') ? '随后按索引切分结果。' : '')
    } else if (key.op === 'Add' && matches('Residual').some((f) => f.output === y(key))) {
      title = '残差相加'
      description = motifs.Residual
    } else [title, description] = opNotes[key.op] || [key.op + ' 运算', '按图中依赖计算这一组张量。']
    if (key.op === 'Concat' && !k) {
      const d = shape(y(key)),
        z = key.attrs.axis < 0 ? key.attrs.axis + d.length : key.attrs.axis
      const lengths = key.allInputs.map((t) => shape(t)[z])
      if (lengths.every(Number.isInteger) && Number.isInteger(d[z]))
        description += ' 轴 ' + z + ' 的长度为 ' + lengths.join(' + ') + ' = ' + d[z] + '。'
    }
    if (k === 'ConvNeXt' || k === 'FFN') {
      const pair = list.filter(linear).slice(0, 2)
      if (pair.length === 2) {
        const widths = [shape(args(pair[0])[0]).at(-1), ...pair.map((n) => shape(y(n)).at(-1))]
        if (widths.every(Number.isInteger)) description += ' 首个前馈层宽度为 ' + widths.join(' → ') + '。'
      }
    }
    const path = list.filter((n) => n.op !== 'Constant').map((n) => n.op)
    let projection
    if (!k && key.op === 'Conv') {
      const dims = kernel(key)
      if (dims.length) title = dims.length === 1 ? '一维卷积 · k=' + dims[0] : dims.join('×') + ' 卷积'
      const a = shape(key.allInputs[0])[1],
        b = shape(y(key))[1]
      if (Number.isInteger(a) && Number.isInteger(b)) description += ' 通道 ' + a + ' → ' + b + '。'
    }
    if (!k && linear(key) && list.filter(linear).length === 1) {
      const a = shape(key.allInputs[0]),
        b = shape(y(key))
      const input = key.op === 'Gemm' && key.attrs?.transA ? a[0] : a.at(-1)
      const width = b.at(-1)
      const matrix = key.op === 'Gemm' || shape(key.allInputs[1]).length >= 2 || key.weightShape?.length >= 2
      const flow =
        matrix && b.length && Number.isInteger(input) && Number.isInteger(width)
          ? input + ' → ' + width
          : null
      projection = { flow }
      if (flow) description += ' 投影维度 ' + flow + '。'
    }
    if (!k && path.length > 1)
      description += ' ' + path.slice(0, 4).join(' → ') + (path.length > 4 ? ' …' : '')
    stages.push({
      title,
      description,
      nodes: list,
      output,
      inputs,
      outputs: outs,
      from,
      projection,
      normalization,
    })
  }
  return { purpose, stages, insights }
}

// Propagate theoretical spatial spans through verified layouts only. Start at
// graph inputs in N,C,spatial order. Never cross an unknown axis transform.
export function spatialSpans(model, report) {
  const fields = new Map()
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
  for (const t of model.inputs) {
    const dims = report.dims.get(t.name)
    if (dims?.length >= 3 && dims.length <= 5) {
      const axes = dims.slice(2).map((_, i) => i + 2)
      fields.set(t.name, { input: t.name, axes, span: axes.map(() => 1), step: axes.map(() => 1), layers: 0 })
    }
  }
  const constants = new Set(Object.keys(model.initializers || {}))
  for (const n of model.nodes) {
    const out = n.outputs[0],
      a = n.attrs || {},
      x = n.allInputs[0],
      dst = report.dims.get(out)
    if (n.op === 'Constant') {
      n.outputs.forEach((t) => constants.add(t))
      continue
    }
    const data = n.allInputs.filter((t) => t && !constants.has(t)),
      f = fields.get(data[0]),
      dims = report.dims.get(data[0])
    if (!dims || !dst || dims.length !== dst.length) continue
    if (!f || !out) continue
    const axes = f.axes,
      rank = dims.length
    const axis = (d) => (d < 0 ? rank + d : d)
    if (['Conv', 'MaxPool', 'AveragePool'].includes(n.op) && data[0] === x) {
      const k = a.kernel_shape || n.weightShape?.slice(2)
      if (!k || k.length !== axes.length || !axes.every((d, i) => d === i + 2)) continue
      const span = k.map((v, i) => f.span[i] + (v - 1) * (a.dilations?.[i] ?? 1) * f.step[i])
      const step = k.map((_, i) => f.step[i] * (a.strides?.[i] ?? 1))
      fields.set(out, { ...f, span, step, layers: f.layers + 1 })
    } else if (n.op === 'Transpose') {
      const perm = a.perm || dims.map((_, i) => rank - 1 - i)
      fields.set(out, { ...f, axes: axes.map((d) => perm.indexOf(d)) })
    } else if (['Add', 'Mul', 'Sub', 'Div', 'Concat'].includes(n.op)) {
      if (n.op === 'Concat' && axis(a.axis) !== 1) continue
      const paths = data.map((t) => fields.get(t))
      if (
        paths.every(
          (q, j) =>
            q &&
            q.input === f.input &&
            same(q.axes, axes) &&
            same(q.step, f.step) &&
            axes.every((d) => report.dims.get(data[j])?.[d] === dst[d])
        )
      ) {
        // Keep only a branch dominating every dimension. Different padding
        // offsets can shift alignment, so describe the longest path only.
        const wide = paths.find((q) => paths.every((r) => q.span.every((v, i) => v >= r.span[i])))
        if (wide) fields.set(out, wide)
      }
    } else if (
      data.length === 1 &&
      x === data[0] &&
      axes.every((d) => dims[d] === dst[d]) &&
      ([
        'Relu',
        'Sigmoid',
        'Tanh',
        'Gelu',
        'Erf',
        'Identity',
        'Cast',
        'Clip',
        'LeakyRelu',
        'Exp',
        'Sqrt',
        'Abs',
        'Neg',
        'Sin',
        'Cos',
      ].includes(n.op) ||
        (n.op === 'LayerNormalization' && axes.every((d) => d < axis(a.axis ?? -1))) ||
        (n.op === 'MatMul' && !axes.includes(rank - 1) && n.weightShape?.length === 2))
    )
      fields.set(out, f)
  }
  return fields
}
