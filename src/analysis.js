'use strict'
// Analysis is read-only. Counts are based on original ONNX nodes, never the folded diagram.
export function analyzeNetwork(net, trace, findings) {
  const init = net.initializers || {}
  const dims = new Map(net.inputs.map((t) => [t.name, t.shape]))
  for (const n of net.nodes) n.outputs.forEach((x, i) => dims.set(x, n.shapes[i]))
  for (const [x, t] of Object.entries(trace?.tensors || {})) if (Array.isArray(t.shape)) dims.set(x, t.shape)
  const product = (d) => (Array.isArray(d) && d.every(Number.isInteger) ? d.reduce((a, b) => a * b, 1) : null)
  const weightNames = (n) => n.weightNames || n.allInputs?.filter((x) => Object.hasOwn(init, x)) || []
  const metrics = new Map()
  for (const n of net.nodes) {
    const shapeX = dims.get(n.allInputs[0]),
      shapeY = dims.get(n.outputs[0])
    const W = n.weightShape || dims.get(n.allInputs[1])
    const cells = product(shapeY)
    let macs = null
    if (n.op === 'Conv' && cells !== null && W?.length >= 3) macs = cells * product(W.slice(1))
    if (n.op === 'MatMul' && cells !== null) {
      const k = shapeX?.at(-1) ?? (W?.length === 1 ? W[0] : W?.at(-2))
      if (Number.isInteger(k)) macs = cells * k
    }
    if (n.op === 'Gemm' && cells !== null) {
      const k = shapeX?.[n.attrs?.transA ? 0 : 1] ?? W?.[n.attrs?.transB ? 1 : 0]
      if (Number.isInteger(k)) macs = cells * k
    }
    const bytes = n.outputs.reduce((s, x) => s + (trace?.tensors[x]?.bytes || 0), 0)
    metrics.set(n, { macs, bytes, weights: weightNames(n) })
  }
  const stats = (nodes) => {
    const keys = new Set(),
      seen = new Set()
    let macs = 0,
      bytes = 0,
      covered = 0,
      eligible = 0,
      params = 0,
      storage = 0
    for (const n of nodes) {
      if (seen.has(n)) continue
      seen.add(n)
      const m = metrics.get(n)
      if (!m) continue
      if (['Conv', 'Gemm', 'MatMul'].includes(n.op)) eligible++
      if (m.macs !== null) {
        covered++
        macs += m.macs
      }
      bytes += m.bytes
      for (const k of m.weights) keys.add(k)
    }
    for (const k of keys) {
      params += init[k]?.count || 0
      storage += init[k]?.bytes || 0
    }
    return { macs, bytes, params, storage, covered, eligible }
  }
  const total = stats(net.nodes)
  total.params = net.weights
  total.storage = Object.values(init).reduce((s, w) => s + w.bytes, 0)
  const byType = new Map(),
    byNode = new Map()
  for (const f of findings) {
    if (!byType.has(f.type)) byType.set(f.type, [])
    byType.get(f.type).push(f)
    for (const n of f.nodes) {
      if (!byNode.has(n)) byNode.set(n, [])
      byNode.get(n).push(f)
    }
  }
  const rows = net.nodes.map((n) => ({ n, ...stats([n]) }))
  const top = (k) => rows.filter((row) => row[k] > 0).sort((a, b) => b[k] - a[k])
  return { total, stats, top, byNode, byType, findings, trace, dims }
}

// Stable barycenter ordering reduces crossings. Long chains wrap without changing execution order.
export function arrangeGraph(nodes, links, levels, aspect) {
  const count = nodes.length,
    depth = Math.max(...levels) + 1
  const columns = Array.from({ length: depth }, () => [])
  levels.forEach((l, i) => columns[l].push(i))
  const breadth = Math.max(...columns.map((c) => c.length))
  const incoming = nodes.map(() => []),
    outgoing = nodes.map(() => [])
  links.forEach(([a, b]) => {
    incoming[b].push(a)
    outgoing[a].push(b)
  })
  const y = []
  function normalize(col) {
    col.forEach((id, j) => (y[id] = j - (col.length - 1) / 2))
  }
  columns.forEach(normalize)
  const mean = (ids, def) => (ids.length ? ids.reduce((s, j) => s + y[j], 0) / ids.length : def)
  if (depth <= Math.max(6, Math.min(9, Math.round(aspect * 4))) && breadth <= 5) {
    for (let r = 0; r < 4; r++) {
      const neighbors = r % 2 ? outgoing : incoming
      for (const col of r % 2 ? columns.slice().reverse() : columns) {
        col.sort((a, b) => mean(neighbors[a], y[a]) - mean(neighbors[b], y[b]))
        normalize(col)
      }
    }
    // Pull long branches toward their connected lane where spacing permits.
    for (const col of columns)
      if (col.length === 1) {
        const id = col[0],
          peers = [...incoming[id], ...outgoing[id]]
        if (peers.length) y[id] = mean(peers, 0) * 0.72
      }
    return levels.map((l, i) => [l, y[i]])
  }
  const target = Math.max(3, Math.min(7, Math.round(Math.sqrt(count * aspect * 1.2))))
  const cols = Math.ceil(count / Math.ceil(count / target))
  return nodes.map((_, i) => [
    Math.floor(i / cols) % 2 ? cols - 1 - (i % cols) : i % cols,
    Math.floor(i / cols),
  ])
}

// Combine successive, connected graph fragments only if their local wiring,
// attributes and initializer shapes match. Contents always remain accessible.
export function repeatGroups(list, graph, net, findings) {
  const actual = (n) => n.members || [n]
  const allowed = (n) =>
    n && !n.endpoint && !['Input', 'Boundary', 'Constant', 'GraphOutput'].includes(n.op) && !n.repeat
  const signature = (members) => {
    const ids = new Map(),
      external = new Map()
    return JSON.stringify(
      members.map((n, i) => {
        const operands = n.allInputs.map((x) => {
          if (ids.has(x)) return ids.get(x)
          if (Object.hasOwn(net.scalars || {}, x)) return ['scalar', net.scalars[x]]
          if (Object.hasOwn(net.initializers || {}, x)) return ['w', net.initializers[x].count]
          if (!external.has(x)) external.set(x, external.size)
          return ['in', external.get(x)]
        })
        n.outputs.forEach((x, j) => ids.set(x, [i, j]))
        return [n.op, n.weightShape, Object.entries(n.attrs || {}).sort(), operands, n.outputs.length]
      })
    )
  }
  const keys = list.map((n) => (allowed(n) ? signature(actual(n)) : null)),
    out = []
  for (let i = 0; i < list.length; ) {
    let best = 0,
      width = 0
    for (let len = 1; len <= Math.min(48, (list.length - i) >> 1); len++) {
      if (keys[i] === null || keys[i] !== keys[i + len]) continue
      const part = list.slice(i, i + len)
      if (!part.every(allowed)) break
      const raw = part.flatMap(actual)
      if (raw.length === 1 && len === 1 && keys[i + 2] !== keys[i]) continue
      const sig = signature(raw)
      let reps = 1,
        previous = new Set(raw.flatMap((n) => n.outputs))
      while (i + (reps + 1) * len <= list.length) {
        const pos = i + reps * len
        if (!part.every((_, k) => keys[i + k] === keys[pos + k])) break
        const next = list.slice(pos, pos + len).flatMap(actual)
        if (!next.some((n) => n.inputs.some((x) => previous.has(x))) || signature(next) !== sig) break
        previous = new Set(next.flatMap((n) => n.outputs))
        reps++
      }
      if (reps >= 2 && reps * len > best) {
        best = reps * len
        width = len
      }
    }
    if (!best) {
      out.push(list[i++])
      continue
    }
    const items = list.slice(i, i + best),
      count = best / width
    const groups = Array.from({ length: count }, (_, j) =>
      items.slice(j * width, (j + 1) * width).flatMap(actual)
    )
    const first = new Set(groups[0])
    const pattern = findings
      .filter(
        (f) => f.nodes.length > 1 && f.nodes.length >= first.size * 0.75 && f.nodes.every((n) => first.has(n))
      )
      .sort((a, b) => b.nodes.length - a.nodes.length)[0]
    const label =
      pattern?.type ||
      items[0].path?.at(-1)?.replace(/[._]\d+$/, '') ||
      (width === 1 ? items[0].op : '重复结构')
    const weights = groups.map((g) => new Set(g.flatMap((n) => n.weightNames || [])))
    const shared =
      weights[0].size &&
      weights.every((set) => set.size === weights[0].size && [...set].every((k) => weights[0].has(k)))
    const anyShared = new Set(weights.flatMap((s) => [...s])).size < weights.reduce((v, s) => v + s.size, 0)
    const share = !weights.some((s) => s.size)
      ? '无直接初始化项'
      : shared
        ? '初始化项共享'
        : anyShared
          ? '部分共享'
          : '初始化项独立'
    const slices = groups.map((g) => g.at(-1))
    const stacked =
      slices.length <= 8
        ? slices
        : Array.from({ length: 8 }, (_, j) => slices[Math.round(((slices.length - 1) * j) / 7)])
    out.push(
      graph.group(groups.flat(), label + ' × ' + count, {
        repeat: items,
        expandable: true,
        subtitle: (pattern?.confidence === '候选' ? '候选 · ' : '') + share,
        stacked,
        count,
        color: 2,
        path: [label],
      })
    )
    i += best
  }
  return out
}
