// Work with exact tensor identity. No file names or node indices are part of
// the grouping, boundary selection, residual or GELU tests.
export function topology(model, all, findings = []) {
  const nodes = model.nodes,
    outputs = new Set(model.outputs),
    producer = new Map(),
    uses = new Map()
  const unique = (a) => [...new Set(a)]
  const parts = (n) => n.name.split('/').filter(Boolean)
  const isConst = (n) => n?.op === 'Constant'
  for (const n of all) {
    for (const y of n.outputs) producer.set(y, n)
    for (const x of n.inputs) {
      if (!uses.has(x)) uses.set(x, new Set())
      uses.get(x).add(n)
    }
  }
  function group(list, name, extra = {}) {
    const members = new Set(list)
    const ys = list.flatMap((n) => n.outputs)
    const boundary = ys.filter((y) => outputs.has(y) || [...(uses.get(y) || [])].some((n) => !members.has(n)))
    const inputs = unique(
      list.flatMap((n) => n.inputs).filter((x) => !members.has(producer.get(x)) && !isConst(producer.get(x)))
    )
    const ordered = unique([...model.outputs.filter((x) => boundary.includes(x)), ...boundary])
    return {
      op: 'Group',
      name,
      members: list,
      inputs,
      outputs: ordered,
      shapes: ordered.map((y) => {
        const n = producer.get(y)
        return n.shapes[n.outputs.indexOf(y)]
      }),
      color: 2,
      ...extra,
    }
  }
  const scalar = (n, v) => Object.hasOwn(model.scalars || {}, n) && Math.abs(model.scalars[n] - v) < 1e-5
  function gelu(n) {
    if (n.op !== 'Div' || !scalar(n.allInputs[1], Math.SQRT2)) return
    const x = n.allInputs[0],
      chain = [n]
    for (const [op, other] of [['Erf'], ['Add', 1], ['Mul', x], ['Mul', 0.5]]) {
      const y = chain.at(-1).outputs[0],
        next = uses.get(y)
      if (outputs.has(y) || next?.size !== 1) return
      const child = [...next][0]
      if (child.op !== op) return
      const z = child.allInputs.find((a) => a !== y)
      if (other !== undefined && (typeof other === 'number' ? !scalar(z, other) : z !== other)) return
      chain.push(child)
    }
    return group(chain, 'GELU', { fused: true, subtitle: 'Erf · 5 算子', color: 5 })
  }
  const patterns = nodes.map(gelu).filter(Boolean)
  const hidden = new Set(patterns.flatMap((g) => g.members))
  const end = new Map(patterns.map((g) => [g.members.at(-1), g]))
  function execute(fuse) {
    const body = all.flatMap((n) =>
      isConst(n) && !outputs.has(n.outputs[0])
        ? []
        : fuse && hidden.has(n)
          ? end.has(n)
            ? [end.get(n)]
            : []
          : [n]
    )
    return body.concat(exits)
  }
  function attr(n) {
    const a = n.attrs || {},
      w = n.weightShape || [],
      group = a.group || 1
    if (n.op === 'Conv') {
      const dw = group > 1 && w[1] === 1 && w[0] % group === 0
      return {
        title: dw ? 'Depthwise Conv' : 'Conv',
        detail: 'k ' + (a.kernel_shape || w.slice(2)).join('×') + ' · group=' + group,
      }
    }
    const module = parts(n).at(-2)
    if (n.op === 'Transpose' && a.perm) return { detail: 'perm ' + a.perm.join(',') }
    if (n.op === 'LayerNormalization') return { detail: 'axis ' + (a.axis ?? -1) }
    if (n.op === 'Add' && n.inputs.filter((t) => !isConst(producer.get(t))).length === 2) {
      const [a, b] = n.inputs
      if ((uses.get(a)?.size > 1 || uses.get(b)?.size > 1) && parts(n).at(-2))
        return { detail: module + ' · 汇聚' }
    }
    if (n.op === 'MatMul' && w.length === 2) return { detail: w.join(' → ') }
    return { detail: module }
  }
  for (const n of nodes) {
    const a = attr(n)
    n.display = a.title
    n.subtitle = a.detail
  }
  const outputNodes = (names) =>
    names.map((y) => ({
      op: 'GraphOutput',
      name: y,
      inputs: [y],
      outputs: [y],
      subtitle: 'Graph Output',
      color: 4,
      endpoint: true,
    }))
  const exits = outputNodes(model.outputs)
  const inputs = all.filter((n) => n.op === 'Input')
  function spectral(list) {
    const set = new Set(list)
    const cos = list.find((n) => n.op === 'Cos'),
      sin = list.find((n) => n.op === 'Sin' && n.inputs[0] === cos?.inputs[0])
    const angle = producer.get(cos?.inputs[0])
    const exp = list.find(
      (n) =>
        n.op === 'Exp' &&
        producer.get(n.inputs[0])?.op === 'Slice' &&
        producer.get(n.inputs[0]).inputs[0] === angle?.inputs[0]
    )
    const mag = producer.get(exp?.inputs[0]),
      clip = list.find((n) => n.op === 'Clip' && n.inputs[0] === exp?.outputs[0])
    if (!cos || !sin || !exp || !clip || angle?.op !== 'Slice' || !set.has(mag) || !set.has(angle))
      return null
    if (
      list.some(
        (n) =>
          ![angle, mag, exp, clip, cos, sin].includes(n) &&
          n.inputs.some((x) => [angle, mag, exp, clip, cos, sin].includes(producer.get(x)))
      )
    )
      return null
    if (![clip, cos, sin].every((n) => outputs.has(n.outputs[0]))) return null
    return { angle, mag, exp, clip, cos, sin }
  }
  function namespace(list, path) {
    // Contiguous siblings keep the contracted graph acyclic when a namespace
    // is revisited later. Constants are visible in the raw operator view.
    const spans = [],
      depth = path.length
    for (const n of list) {
      if (isConst(n) && !outputs.has(n.outputs[0])) continue
      const p = parts(n),
        key = p.length > depth + 1 ? p[depth] : null
      if (!key || spans.at(-1)?.key !== key) spans.push({ key, list: [] })
      spans.at(-1).list.push(n)
    }
    return spans.map(({ key, list }) => {
      if (!key) return list[0]
      const next = path.concat(key),
        spec = spectral(list)
      const members = new Set(list)
      const blocks = findings.filter((f) => f.type === 'ConvNeXt' && f.nodes.every((n) => members.has(n)))
      // A skip must feed both Add directly and its other operand transitively.
      const residuals = list.filter((n) => {
        if (n.op !== 'Add' || n.inputs.length !== 2) return false
        return n.inputs.some((x, i) => {
          if (!(uses.get(x)?.size > 1) || isConst(producer.get(x))) return false
          const pending = [n.inputs[1 - i]],
            seen = new Set()
          while (pending.length) {
            const y = pending.pop()
            if (y === x) return true
            if (seen.has(y)) continue
            seen.add(y)
            const source = producer.get(y)
            if (source && source.order >= list[0].order) pending.push(...source.inputs)
          }
          return false
        })
      })
      const residual = residuals.length > 0
      const summary = spec
        ? '幅度 + 相位'
        : blocks.length > 1
          ? blocks.length + ' × ConvNeXt'
          : residual
            ? '残差块 · Add'
            : list.length === 1
              ? list[0].display || list[0].op
              : patterns.some((g) => g.members.length === list.length && g.members[0] === list[0])
                ? 'GELU'
                : list.length + ' 算子'
      return group(list, key, {
        path: next,
        subtitle: summary,
        color: spec ? 3 : residual ? 2 : 1,
        expandable: true,
        blocks,
        spec,
        stacked: residuals.length > 1 ? residuals.slice(0, 8) : null,
      })
    })
  }
  function children(parent) {
    const list = parent ? parent.members : nodes
    const spec = parent?.spec
    let body
    if (spec) {
      const { angle, mag, exp, clip, cos, sin } = spec
      const branch = new Set([angle, mag, exp, clip, cos, sin])
      const prefix = list.filter((n) => !branch.has(n))
      body = [
        ...(prefix.length
          ? [group(prefix, 'Projection', { subtitle: '投影与切分索引', color: 2, raw: true })]
          : []),
        group([mag, exp, clip], 'Magnitude', { subtitle: 'Slice → Exp → Clip', color: 3, raw: true }),
        group([angle], 'Phase', { subtitle: 'Slice · 相位', color: 5, raw: true }),
        cos,
        sin,
      ]
    } else body = namespace(list, parent?.path || [])
    const entry = parent
      ? parent.inputs.map((x) => ({
          name: producer.get(x)?.name.split('/').at(-1) || x,
          op: 'Boundary',
          inputs: [],
          outputs: [x],
          subtitle: '模块输入',
          color: 0,
        }))
      : inputs
    const exits = parent ? parent.outputs : model.outputs
    const ends = outputNodes(exits)
    for (const e of ends)
      if (!outputs.has(e.name)) {
        e.name = 'Output'
        e.subtitle = '模块输出'
      }
    return [...entry, ...body, ...ends]
  }
  function adjacency(list) {
    const byTensor = new Map(),
      incoming = list.map(() => new Set()),
      outgoing = list.map(() => new Set())
    list.forEach((n, i) => {
      if (!n.endpoint) for (const y of n.outputs) byTensor.set(y, i)
    })
    list.forEach((n, i) => {
      for (const x of n.inputs) {
        const src = byTensor.get(x)
        if (src !== undefined && src !== i) {
          incoming[i].add(src)
          outgoing[src].add(i)
        }
      }
    })
    return { incoming, outgoing }
  }
  return { children, execute, patterns, producer, uses, adjacency, group }
}
