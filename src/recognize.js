// Recognition is a read-only overlay. Each result points to the actual operators
// and exit tensor. Names and exporter-specific node numbering are never used.
export function recognize(model) {
  const nodes = model.nodes,
    pos = new Map(),
    producer = new Map(),
    users = new Map()
  const shapes = new Map((model.inputs || []).map((x) => [x.name, x.shape]))
  const input = (n) => n?.allInputs || n?.inputs || [],
    out = (n) => n?.outputs?.[0]
  const parent = (n, i = 0) => producer.get(input(n)[i])
  const scalar = (x) => (Object.hasOwn(model.scalars || {}, x) ? model.scalars[x] : undefined)
  const near = (x, k) => Math.abs(scalar(x) - k) < 1e-5
  const other = (n, x) => input(n).find((t) => t !== x)
  const init = new Set(Object.keys(model.initializers || {}))
  const fixed = (x) => init.has(x) || producer.get(x)?.op === 'Constant' || scalar(x) !== undefined
  nodes.forEach((n, i) => {
    pos.set(n, i)
    n.outputs.forEach((y, j) => {
      if (y) {
        producer.set(y, n)
        shapes.set(y, n.shapes?.[j])
      }
    })
    for (const x of input(n))
      if (x) {
        if (!users.has(x)) users.set(x, new Set())
        users.get(x).add(n)
      }
    for (const x of n.weightNames || []) init.add(x)
    if (n.weightShape) init.add(input(n)[1])
    if (n.op === 'Identity' && fixed(input(n)[0])) init.add(out(n))
  })
  function onlyChild(n, op) {
    const cs = users.get(out(n))
    if (cs?.size !== 1) return
    const c = cs.values().next().value
    if (c.op === op) return c
  }
  const results = [],
    priority = new Map(),
    identities = new Set()
  function add(type, parts, evidence, rank = 1, confidence = '高', last = parts.at(-1)) {
    const output = out(last)
    if (!output) return
    const id = type + '|' + output
    if (identities.has(id)) return
    identities.add(id)
    const found = {
      type,
      confidence,
      evidence,
      nodes: [...new Set(parts.filter(Boolean))].sort((a, b) => pos.get(a) - pos.get(b)),
      output,
    }
    results.push(found)
    priority.set(found, rank)
    return found
  }
  const linear = new Map(),
    activation = new Map(),
    norm = new Map(),
    depthwise = new Set(),
    ffns = [],
    attention = []
  const nativeNorm = {
    LayerNormalization: 'LayerNorm',
    BatchNormalization: 'BatchNorm',
    InstanceNormalization: 'InstanceNorm',
    GroupNormalization: 'GroupNorm',
    RMSNormalization: 'RMSNorm',
  }
  const nativeActs = new Set([
    'Relu',
    'LeakyRelu',
    'Elu',
    'Gelu',
    'Sigmoid',
    'Tanh',
    'Softplus',
    'Swish',
    'HardSwish',
    'PRelu',
    'Mish',
  ])
  function act(type, chain, note) {
    const part = add(type, chain, [note], chain.length > 1 ? 2 : 1)
    if (part) activation.set(part.output, { part, x: input(chain[0])[0] })
  }
  for (const n of nodes) {
    const a = n.attrs || {},
      x = input(n)[0],
      weight = input(n)[1]
    const w = n.weightShape || (fixed(weight) ? shapes.get(weight) : null)
    if (n.op === 'Conv' || n.op === 'ConvTranspose') {
      const kernel = a.kernel_shape || w?.slice(2)
      if (!kernel?.length) continue
      const groups = a.group || 1,
        dw = n.op === 'Conv' && groups > 1 && w?.[1] === 1 && w[0] % groups === 0
      if (dw) depthwise.add(n)
      const evidence = [
        '核 ' + kernel.join(' × ') + '，分组数 ' + groups,
        '步长 ' + (a.strides || kernel.map(() => 1)).join(' × '),
      ]
      if (w) evidence.push('权重 [' + w.join(', ') + ']')
      if (dw) evidence.push('每组只接收一个输入通道')
      add((dw ? 'Depthwise ' : '') + n.op + kernel.length + 'd', [n], evidence, 2)
    } else if (['Gemm', 'MatMul'].includes(n.op) && w?.length === 2 && !fixed(x)) {
      const [din, dout] = a.transB ? [w[1], w[0]] : w
      if (n.op === 'Gemm' && (a.transA || (input(n)[2] && !fixed(input(n)[2])))) continue
      const child = onlyChild(n, 'Add')
      const bias = child && fixed(other(child, out(n))) ? child : null
      const chain = bias ? [n, bias] : [n]
      const part = add(
        'Linear',
        chain,
        [n.op + ' 使用常量二维权重', din + ' → ' + dout, bias || input(n)[2] ? '含固定偏置' : '未合并偏置'],
        2
      )
      if (part) linear.set(part.output, { part, din, dout, x })
    } else if (Object.hasOwn(nativeNorm, n.op)) {
      const type = nativeNorm[n.op]
      const part = add(
        type,
        [n],
        [
          '原生 ' + n.op + ' 算子',
          ...(['RMSNorm', 'LayerNorm'].includes(type) ? ['归一化起始轴 ' + (a.axis ?? -1)] : []),
          ...('epsilon' in a ? ['ε ≈ ' + a.epsilon.toPrecision(3)] : []),
        ],
        2
      )
      if (part) norm.set(part.output, { part, x })
    } else if (nativeActs.has(n.op)) {
      act(n.op === 'Gelu' ? 'GELU' : n.op, [n], '原生 ' + n.op + ' 算子')
    } else if (n.op === 'Softmax') {
      add(n.op, [n], ['原生 ' + n.op + ' 算子'])
    } else if (n.op === 'Div' && near(input(n)[1], Math.SQRT2)) {
      const erf = onlyChild(n, 'Erf'),
        plus = onlyChild(erf, 'Add'),
        mul = onlyChild(plus, 'Mul'),
        half = onlyChild(mul, 'Mul')
      if (
        half &&
        near(other(plus, out(erf)), 1) &&
        other(mul, out(plus)) === x &&
        near(other(half, out(mul)), 0.5)
      )
        act('GELU', [n, erf, plus, mul, half], '校验了 x / √2、Erf、加 1、乘原输入和乘 0.5')
    } else if (n.op === 'Mul') {
      const sig = input(n)
        .map((y) => producer.get(y))
        .find((k) => k?.op === 'Sigmoid' && input(k)[0] === other(n, out(k)))
      if (sig) act('SiLU', [sig, n], '同一输入分支计算 x × Sigmoid(x)')
    } else if (n.op === 'Attention' || n.op === 'MultiHeadAttention') {
      const part = add('Attention', [n], ['原生 ' + n.op + ' 算子'], 4)
      if (part) attention.push(part)
    }
  }
  // Verify a shared numerator, squared deviation, mean, epsilon and sqrt.
  for (const n of nodes) {
    if (n.op !== 'Div' || parent(n, 1)?.op !== 'Sqrt') continue
    const sqrt = parent(n, 1),
      plus = parent(sqrt)
    if (plus?.op !== 'Add') continue
    const mean = input(plus)
      .map((x) => producer.get(x))
      .find((v) => v?.op === 'ReduceMean')
    const eps = scalar(other(plus, out(mean))),
      square = parent(mean),
      u = input(n)[0]
    if (!mean || !(eps > 0 && eps < 0.1) || input(square)[0] !== u) continue
    if (
      !(
        (square?.op === 'Pow' && near(input(square)[1], 2)) ||
        (square?.op === 'Mul' && input(square)[1] === u)
      )
    )
      continue
    const sub = producer.get(u),
      avg = parent(sub, 1)
    const centered = sub?.op === 'Sub' && avg?.op === 'ReduceMean' && input(avg)[0] === input(sub)[0]
    const scale = onlyChild(n, 'Mul'),
      beta = onlyChild(scale, 'Add')
    const chain = [...(centered ? [avg, sub] : []), square, mean, plus, sqrt, n]
    if (scale && fixed(other(scale, out(n)))) {
      chain.push(scale)
      if (beta && fixed(other(beta, out(scale)))) chain.push(beta)
    }
    const axes = mean.attrs?.axes
    const certain =
      axes?.length === 1 && axes[0] === -1 && (!centered || String(avg.attrs?.axes) === String(axes))
    const part = add(
      centered ? 'LayerNorm' : 'RMSNorm',
      chain,
      [
        centered ? '共享减均值后的输入' : '对输入直接平方',
        '平方 → ReduceMean → 加 ε → Sqrt → Div',
        certain ? '沿最后一维归一化' : '无法确认是否沿最后一维归一化',
      ],
      3,
      certain ? '高' : '候选'
    )
    if (part) norm.set(part.output, { part, x: centered ? input(sub)[0] : u })
  }
  for (const b of linear.values()) {
    const middle = activation.get(b.x),
      a = linear.get(middle?.x)
    if (!a || a.dout !== b.din || a.din !== b.dout || a.dout <= a.din) continue
    const part = add(
      'FFN',
      [...a.part.nodes, ...middle.part.nodes, ...b.part.nodes],
      [
        '两次线性变换间为 ' + middle.part.type,
        '通道先扩张再恢复，' + a.din + ' → ' + a.dout + ' → ' + b.dout,
      ],
      4
    )
    if (part) ffns.push({ part, middle, x: a.x })
  }
  for (const n of nodes) {
    if (n.op !== 'Softmax') continue
    const weighted = onlyChild(n, 'MatMul')
    if (!weighted || parent(weighted) !== n || fixed(input(weighted)[1])) continue
    let score = parent(n)
    const path = []
    while (path.length < 5 && ['Add', 'Mul', 'Div', 'Cast', 'Where'].includes(score?.op)) {
      path.push(score)
      score = input(score)
        .map((x) => producer.get(x))
        .find((k) => k && ['MatMul', 'Div', 'Mul', 'Add', 'Cast'].includes(k.op))
    }
    if (score?.op !== 'MatMul' || input(score).some(fixed)) continue
    const q = shapes.get(input(score)[0]),
      v = shapes.get(input(weighted)[1])
    const perm = parent(score, 1)?.attrs?.perm
    const transposed =
      parent(score, 1)?.op === 'Transpose' &&
      (!perm || perm.at(-1) === perm.length - 2 || perm.at(-1) === perm.length - 3)
    const axis = n.attrs?.axis
    const certain =
      transposed && q?.length >= 3 && q.length === v?.length && (axis === -1 || axis === q.length - 1)
    const evidence = ['分数矩阵经 Softmax 后作为第二次 MatMul 的左输入', 'Q 与 V 均为动态张量']
    if (transposed) evidence.push('第二操作数经过转置')
    if (q?.length === 4) evidence.push('Q 形状 [' + q.join(', ') + ']')
    const part = add('Attention', [score, ...path, n, weighted], evidence, 5, certain ? '高' : '候选')
    if (part) attention.push(part)
  }
  // Reverse dataflow to prove an identity shortcut. Avoid shape-only paths.
  const residuals = []
  for (const n of nodes) {
    if (n.op !== 'Add' || input(n).length !== 2 || input(n).some(fixed)) continue
    for (const x of input(n)) {
      if (!(users.get(x)?.size >= 2)) continue
      const y = other(n, x),
        left = shapes.get(x),
        right = shapes.get(y)
      const known = left?.length && right?.length
      if (!y || (known && JSON.stringify(left) !== JSON.stringify(right))) continue
      const floor = pos.get(producer.get(x)) ?? -1,
        seen = new Map()
      function trace(t) {
        if (t === x) return true
        if (seen.has(t)) return seen.get(t)
        const op = producer.get(t)
        if (!op || pos.get(op) <= floor || seen.size >= 256 || ['Shape', 'Size', 'Constant'].includes(op.op))
          return false
        seen.set(t, false)
        const args = ['Reshape', 'Slice', 'Gather', 'Expand', 'Unsqueeze', 'Squeeze'].includes(op.op)
          ? input(op).slice(0, 1)
          : input(op)
        let reachable = false
        for (const arg of args) if (trace(arg)) reachable = true
        seen.set(t, reachable)
        return reachable
      }
      if (!trace(y)) continue
      const branch = new Set([...seen].filter(([, ok]) => ok).map(([key]) => producer.get(key)))
      if (
        !branch.size ||
        ![...branch].some((k) =>
          [
            'Gemm',
            'Conv',
            'MatMul',
            'Attention',
            'Relu',
            'LayerNormalization',
            'BatchNormalization',
          ].includes(k.op)
        )
      )
        continue
      const part = add(
        'Residual',
        [...branch, n],
        [
          '同一张量直连 Add 并通过 ' + branch.size + ' 个算子的变换分支汇合',
          known ? '汇合形状 [' + left.join(', ') + ']' : '形状未解析',
        ],
        3,
        known ? '高' : '候选'
      )
      residuals.push({ part, x, branch })
      break
    }
  }
  for (const r of residuals) {
    const f = ffns.find((b) => r.branch.has(b.part.nodes[0]) && r.branch.has(b.part.nodes.at(-1)))
    if (!f) continue
    const depth = [...r.branch].find((k) => depthwise.has(k))
    const pre = norm.get(f.x)
    if (
      depth &&
      pre?.part.type === 'LayerNorm' &&
      f.middle.part.type === 'GELU' &&
      pos.get(depth) < pos.get(pre.part.nodes[0])
    ) {
      add(
        'ConvNeXt',
        r.part.nodes,
        ['逐通道卷积接 LayerNorm', 'GELU 前馈扩张与收缩', '输入绕过主分支并经 Add 汇合'],
        7,
        '候选'
      )
      continue
    }
    const before = norm.get(r.x)
    const earlier = residuals.find((k) => k.part.output === (before?.x ?? r.x))
    if (
      !earlier ||
      !attention.some((a) => earlier.branch.has(a.nodes[0]) && earlier.branch.has(a.nodes.at(-1)))
    )
      continue
    const post = [...norm.values()].find((k) => k.x === r.part.output)
    if (!before && !pre) continue
    const chain = [
      ...earlier.part.nodes,
      ...(before?.part.nodes || []),
      ...r.part.nodes,
      ...(post?.part.nodes || []),
    ]
    add(
      'Transformer Block',
      chain,
      ['注意力与 FFN 顺序连接', '两条残差支路均由原输入回接', '存在归一化路径'],
      8,
      '候选'
    )
  }
  return results.sort(
    (a, b) => priority.get(b) - priority.get(a) || pos.get(a.nodes[0]) - pos.get(b.nodes[0])
  )
}
