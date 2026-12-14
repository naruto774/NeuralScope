/* Tensor view: values are captured endpoints. Only exact index mappings are
   drawn as cell-to-cell correspondences. Other transitions illustrate flow. */
export function makeTensorView(getPlane) {
  let active
  const clamp = (x) => Math.max(0, Math.min(1, x))
  const dims = (s) => (s == null ? '动态形状' : s.length ? s.map((k) => k ?? '?').join(' × ') : '标量')
  const fmt = (x) => (x == null ? 'NaN / Inf' : Number(x).toPrecision(5))
  const get = (obj, k) => (obj && Object.hasOwn(obj, k) ? obj[k] : null)
  const style = `
  :host{display:block;width:100%;height:100%;font:14px Arial,"Noto Sans CJK SC",sans-serif;color:#273553}
  *{box-sizing:border-box}section{height:100%;display:flex;flex-direction:column;align-items:stretch;gap:9px;justify-content:center;padding:12px 3%;min-height:275px}
  h2{text-align:center;margin:0;color:#4f42ad;font-size:20px;font-weight:600}
  small,.sub{font-size:12px;color:#677894;text-align:center;margin:0;line-height:1.55;overflow-wrap:anywhere}
  .ports{display:flex;gap:8%;justify-content:space-around}.port{display:grid;gap:5px;justify-items:center;text-align:center;width:45%}
  select,button{min-width:0;max-width:100%;cursor:pointer;font:inherit;color:#304268;background:#ffffffea;padding:7px 10px;border:1px solid #d8e0ef;border-radius:8px}
  select{font:12px monospace;text-overflow:ellipsis;width:100%}
  button:hover{background:#eeebff}button:disabled{opacity:.55}
  .shape{font-weight:600;font-size:16px;overflow-wrap:anywhere}
  .scene{width:100%;flex:1;min-height:105px;max-height:420px;position:relative}
  svg{width:100%;height:100%;display:block;overflow:visible}
  .status{font:13px monospace;text-align:center;min-height:16px;color:#4c5782}
  .controls{display:flex;align-items:center;gap:14px;width:min(650px,96%);margin:0 auto}
  input{flex:1;min-width:12px;accent-color:#6a51d7}
  .controls button{white-space:nowrap;font-size:13px}
  .bar{display:inline-block;background:linear-gradient(90deg,#2687b7,#ebf0f9,#7853d7);border-radius:4px;width:95px;height:9px;margin:0 6px}
  .legend{display:flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap}
  .header{display:flex;justify-content:center;gap:10px;align-items:center}
  .header small{background:#e8f2f1;color:#1b7d74;border-radius:5px;padding:3px 6px}
  .port button{border:none;color:#6758c1;font-size:12px;padding:4px 7px;background:#f1efff}
  [hidden]{display:none!important}
  `
  function axis(v, n) {
    return v < 0 ? v + n : v
  }
  function unravel(i, shape) {
    const out = []
    for (let d = shape.length - 1; d >= 0; d--) {
      out[d] = i % shape[d]
      i = Math.floor(i / shape[d])
    }
    return out
  }
  function describe(node, input, output) {
    const a = node.attrs || {},
      w = node.weightShape || [],
      op = node.op,
      rank = input?.length || 0
    const perm = a.perm || Array.from({ length: rank }, (_, i) => rank - i - 1)
    switch (op) {
      case 'Transpose':
        return '轴顺序  [' + perm.join(', ') + ']  ·  调整维度顺序，保留元素'
      case 'Reshape':
      case 'Flatten':
      case 'Squeeze':
      case 'Unsqueeze':
        return '按展平顺序重新排列 · 元素总数保持不变'
      case 'Concat':
        return '沿轴 ' + a.axis + ' 拼接 ' + node.inputs.length + ' 路输入'
      case 'Split':
        return '沿轴 ' + (a.axis ?? 0) + ' 切分为 ' + node.outputs.length + ' 路输出'
      case 'Conv':
      case 'ConvTranspose':
        return (
          (w[1] === 1 && a.group > 1 ? '逐通道卷积 · ' : '卷积 · ') +
          '卷积核 ' +
          (a.kernel_shape || w.slice(2)).join('×') +
          ' · 步长 ' +
          (a.strides || [1]).join('×') +
          ' · 分组 ' +
          (a.group || 1)
        )
      case 'MatMul':
      case 'Gemm':
      case 'Linear':
        return (
          '矩阵乘法' +
          (w.length ? ' · 权重 ' + dims(w) : '') +
          (a.transB ? ' · B 转置' : '') +
          (op === 'Gemm' && node.allInputs?.[2] ? ' · 加偏置' : '')
        )
      case 'Softmax':
        return '沿轴 ' + (a.axis ?? '默认') + ' 归一化为概率'
      case 'LayerNormalization':
        return '从轴 ' + (a.axis ?? -1) + ' 开始归一化'
      case 'Input':
        return '模型输入 · 选择下游算子观察变换'
      default:
        return [
          node.display || op,
          ...(a.axis != null ? ['轴 ' + a.axis] : []),
          ...(node.inputs.length > 1 ? ['输入 × ' + node.inputs.length] : []),
          ...(node.outputs.length > 1 ? ['输出 × ' + node.outputs.length] : []),
        ].join(' · ')
    }
  }
  function mapper(node, input, output, tensors) {
    const op = node.op,
      a = node.attrs || {},
      before = get(tensors, input),
      after = get(tensors, output)
    if (!before || !after || !before.count || !after.count) return null
    const src = before.shape,
      dst = after.shape
    if (op === 'Transpose') {
      const perm = a.perm || src.map((_, i) => src.length - i - 1)
      return (pos) => perm.map((d) => pos[d])
    }
    if (
      ['Reshape', 'Flatten', 'Squeeze', 'Unsqueeze', 'Identity'].includes(op) &&
      before.count === after.count
    ) {
      return (pos) =>
        unravel(
          pos.reduce((k, n, d) => k * src[d] + n, 0),
          dst
        )
    }
    if (['Concat', 'Split'].includes(op)) {
      const cat = op === 'Concat',
        dim = axis(a.axis ?? 0, src.length)
      const names = cat ? node.allInputs || node.inputs : node.outputs
      const target = names.indexOf(cat ? input : output)
      if (target < 0) return null
      let offset = 0
      for (const k of names.slice(0, target)) {
        const extent = get(tensors, k)?.shape[dim]
        if (!Number.isInteger(extent)) return null
        offset += extent
      }
      return (pos) => {
        const mapped = pos.slice()
        mapped[dim] += cat ? offset : -offset
        return mapped
      }
    }
    return null
  }
  async function plane(name, t, model, result, signal, axes) {
    if (!t?.count) return null
    const s = t.shape
    if (s.length < 2) {
      const w = t.values.length
      return {
        h: 1,
        w,
        values: t.values,
        at: (i) => (s.length ? [Math.floor((i * (t.count - 1)) / Math.max(1, w - 1))] : []),
        label: w < t.count ? '等距抽取 ' + w + ' 项' : '全部 ' + w + ' 项',
      }
    }
    const [row, col] = axes
    const indices = s.map(() => 0)
    if (signal.aborted) return null
    const p = await getPlane({ name, id: model.id, runId: result.runId, indices, row, col })
    if (signal.aborted) return null
    const { rows: h, cols: w, rowIndices: ri, colIndices: ci, values } = p
    return {
      h,
      w,
      values,
      at: (i) => {
        const k = indices.slice()
        k[row] = ri[Math.floor(i / w)]
        k[col] = ci[i % w]
        return k
      },
      label:
        '轴 ' +
        row +
        ' × ' +
        col +
        ' · ' +
        h +
        ' × ' +
        w +
        (h < s[row] || w < s[col] ? ' 抽样' : '') +
        (s.length > 2 ? ' · 其余轴取 0' : ''),
    }
  }
  function bestAxes(t) {
    const s = t?.shape || []
    if (s.length < 2) return []
    const a = s.flatMap((n, i) => (n > 1 ? [i] : []))
    return a.length >= 2 ? a.slice(-2) : [s.length - 2, s.length - 1]
  }
  function color(v, limit) {
    if (v == null) return '#e68a39'
    const scale = Math.pow(clamp(Math.abs(v) / limit), 0.65)
    const dest = v < 0 ? [23, 129, 182] : [104, 66, 209]
    return 'rgb(' + [238, 242, 251].map((n, i) => Math.round(n + (dest[i] - n) * scale)).join(',') + ')'
  }
  function texture(p, limit) {
    const canvas = document.createElement('canvas'),
      ctx = canvas.getContext('2d')
    const tile = p.w * p.h <= 256 ? 16 : 1
    canvas.width = p.w * tile
    canvas.height = p.h * tile
    p.values.forEach((v, i) => {
      ctx.fillStyle = color(v, limit)
      ctx.fillRect((i % p.w) * tile, Math.floor(i / p.w) * tile, tile - (tile > 1), tile - (tile > 1))
    })
    return canvas.toDataURL()
  }
  function mount(container, { node, model, result, output, select }) {
    destroy()
    if (!container || !node) return
    const host = document.createElement('div')
    host.style.cssText = 'display:block;width:100%;height:100%;min-height:300px'
    container.append(host)
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML =
      '<style>' +
      style +
      '</style><section><div class="header"><h2></h2><small id="source"></small></div><p id="desc" class="sub"></p><div class="ports"></div><div class="scene"><svg viewBox="0 0 940 320"></svg></div><div class="status"></div><small class="legend"></small><div class="controls"><button id="replay">↻ 重播</button><input id="scrub" type="range" min="0" max="1000" value="1000" aria-label="变换进度"><button id="next">下游 →</button></div></section>'
    const $ = (q) => root.querySelector(q)
    const controller = new AbortController()
    const state = (active = { host, controller, frame: 0, t: 1, paint: () => {}, generation: 0 })
    const byName = new Map()
    model.inputs.forEach((x) => byName.set(x.name, x.shape))
    model.nodes.forEach((n) => n.outputs.forEach((x, i) => byName.set(x, n.shapes?.[i])))
    const tensors = result?.tensors
    const ports = []
    const inputs = node.inputs.filter(Boolean),
      outputs = node.outputs.filter(Boolean)
    const outs = outputs.length ? outputs : output ? [output] : []
    const single = inputs.length === 0
    const downstream = document.createElement('select')
    $('#next').before(downstream)

    const validNames = new Set([...byName.keys()])
    const sides = [single ? [] : inputs, outs]
    for (const [j, names] of sides.entries()) {
      const el = document.createElement('div')
      el.className = 'port'
      el.innerHTML = '<button></button><select></select><div class="shape"></div><small></small>'
      const sel = el.querySelector('select'),
        btn = el.querySelector('button')
      for (const n of names) sel.append(new Option(n, n))
      if (j === 1 && names.includes(output)) sel.value = output
      sel.onchange = refresh
      btn.textContent = j ? '输出张量' : '← 查看输入来源'
      btn.disabled = j || !select
      btn.onclick = () => {
        if (validNames.has(sel.value)) select?.(sel.value)
      }
      ports.push({ el, sel, shape: el.querySelector('.shape'), meta: el.querySelector('small') })
      $('.ports').append(el)
      el.hidden = names.length === 0
    }
    function refresh() {
      const generation = ++state.generation
      const keys = ports.map((p) => p.sel.value),
        ts = keys.map((n) => get(tensors, n)),
        shapes = keys.map((key, i) => ts[i]?.shape || byName.get(key))
      const transform = mapper(node, keys[0], keys[1], tensors)
      $('h2').textContent = node.display || node.op
      $('#source').textContent = result ? 'ORT · 实测端点' : '结构预览'
      $('#desc').textContent = describe(node, ...shapes)
      downstream.replaceChildren()
      for (const n of model.nodes.filter((n) => n.inputs.includes(keys[1]) && n.outputs.length)) {
        downstream.append(new Option(n.name, n.outputs[0]))
      }
      downstream.hidden = downstream.options.length < 2
      $('#next').disabled = !select || !downstream.options.length
      $('#next').onclick = () => select?.(downstream.value)
      for (const [i, p] of ports.entries()) {
        p.sel.title = keys[i]
        p.shape.textContent = dims(shapes[i])
        p.meta.textContent = ts[i]?.dtype || '未采集'
        p.sel.setAttribute('aria-label', i ? '输出张量' : '输入张量')
      }
      const svg = $('svg')
      svg.replaceChildren()
      state.paint = () => {}
      const sides = []
      const tag = (name, props, parent = svg) => {
        const el = document.createElementNS('http://www.w3.org/2000/svg', name)
        for (const [k, v] of Object.entries(props)) el.setAttribute(k, v)
        parent.append(el)
        return el
      }
      function side(i) {
        const g = tag('g', {})
        const [h, w] = bestAxes(ts[i]).map((a) => ts[i].shape[a])
        const ratio = Math.sqrt((w || 2) / (h || 1))
        const W = clamp(ratio) * 138 + 150,
          H = 115 + clamp(1 / ratio) * 99
        const X = single ? 470 : i ? 730 : 210,
          Y = 158
        const depth = shapes[i]?.length >= 3 ? 18 : 9
        const skew = 0.105
        const a = X - W / 2,
          b = Y - (H + W * skew) / 2
        const point = (x, y) => [a + x * W, b + x * W * skew + y * H]
        const base = tag('g', { transform: 'matrix(1 ' + skew + ' 0 1 ' + a + ' ' + b + ')' }, g)
        const fill = i ? '#c6b9f9' : '#aad6ec'
        tag('rect', { x: -4, y: 17, width: W + 10, height: H, fill: '#566788', opacity: 0.075, rx: 8 }, base)
        tag(
          'polygon',
          {
            points: '0,0 ' + depth + ',-' + depth + ' ' + (W + depth) + ',-' + depth + ' ' + W + ',0',
            fill,
            opacity: 0.66,
          },
          base
        )
        tag(
          'polygon',
          {
            points:
              W +
              ',0 ' +
              (W + depth) +
              ',-' +
              depth +
              ' ' +
              (W + depth) +
              ',' +
              (H - depth) +
              ' ' +
              W +
              ',' +
              H,
            fill,
          },
          base
        )
        tag('rect', { width: W, height: H, fill: '#edf1fb', stroke: fill, 'stroke-width': 3 }, base)
        const image = tag(
          'image',
          { width: W, height: H, preserveAspectRatio: 'none', style: 'image-rendering:pixelated' },
          base
        )
        const caption = tag(
          'text',
          { x: X, y: 305, fill: '#647393', 'font-size': 15, 'text-anchor': 'middle' },
          g
        )
        caption.textContent = ts[i]
          ? ts[i].count.toLocaleString() + ' 个元素 · ' + ts[i].dtype
          : dims(shapes[i])
        const marker = tag(
          'circle',
          { r: 6, fill: '#fff', stroke: '#4b34ae', 'stroke-width': 3, visibility: 'hidden' },
          g
        )
        sides[i] = { W, H, point, marker, base, image }
      }
      if (!single) side(0)
      side(1)
      const arrow = single
        ? null
        : tag('path', {
            d: 'M392 158 H546 M535 149 L546 158 L535 167',
            stroke: '#9588d9',
            'stroke-width': 2.2,
            fill: 'none',
          })
      const hint = single
        ? null
        : tag('text', { x: 470, y: 134, 'font-size': 14, 'text-anchor': 'middle', fill: '#7667bd' })
      if (hint) hint.textContent = transform ? '索引映射' : '计算示意'
      const status = $('.status'),
        legend = $('.legend')
      status.textContent = result ? '读取张量切片…' : '运行推理后可查看真实切片'
      legend.textContent = '几何尺寸按比例压缩 · 动画不代表内核执行顺序'
      if (!result) return
      const limit = Math.max(1e-12, ...ts.flatMap((t) => (t ? [Math.abs(t.min), Math.abs(t.max)] : [])))
      const axes = ts.map(bestAxes)
      if (node.op === 'Transpose' && axes[0].length === 2) {
        const perm = node.attrs?.perm || shapes[0].map((_, i) => shapes[0].length - 1 - i)
        axes[1] = axes[0].map((a) => perm.indexOf(a)).sort((a, b) => a - b)
      }
      Promise.all(keys.map((key, i) => plane(key, ts[i], model, result, controller.signal, axes[i])))
        .then((ps) => {
          if (generation !== state.generation || active !== state) return
          const locations = ps.map((p, i) => {
            if (!p) return null
            ports[i].meta.textContent = p.label
            const { image, point, marker } = sides[i]
            marker.style.pointerEvents = 'none'
            image.setAttribute('href', texture(p, limit))
            const locate = (k) => point(((k % p.w) + 0.5) / p.w, (Math.floor(k / p.w) + 0.5) / p.h)
            image.onpointermove = (e) => {
              const local = new DOMPoint(e.clientX, e.clientY).matrixTransform(image.getScreenCTM().inverse())
              const x = Math.min(p.w - 1, Math.floor(clamp(local.x / sides[i].W) * p.w))
              const y = Math.min(p.h - 1, Math.floor(clamp(local.y / sides[i].H) * p.h))
              const k = y * p.w + x
              const coords = p.at(k),
                [mx, my] = locate(k)
              marker.setAttribute('visibility', 'visible')
              marker.setAttribute('cx', mx)
              marker.setAttribute('cy', my)
              let detail = (i ? '输出' : '输入') + ' [' + coords.join(', ') + '] = ' + fmt(p.values[k])
              if (!i && transform) {
                const next = transform(coords)
                if (next.every((a, d) => a >= 0 && a < ts[1].shape[d]))
                  detail += '    →    输出 [' + next.join(', ') + ']'
              }
              status.textContent = detail
            }
            image.onpointerleave = () => marker.setAttribute('visibility', 'hidden')
            return locate
          })
          const flow = []
          if (transform && ps[0] && ps[1]) {
            const [src, dst] = ps
            const targets = new Map()
            const step = Math.max(1, Math.floor(src.values.length / 128))
            for (let i = 0; i < src.values.length; i += step) targets.set(transform(src.at(i)).join(','), i)
            for (let j = 0; j < dst.values.length && flow.length < 20; j++) {
              const i = targets.get(dst.at(j).join(','))
              if (i !== undefined) flow.push({ a: locations[0](i), b: locations[1](j), i, j })
            }
          }
          legend.innerHTML =
            '<span>−' +
            fmt(limit) +
            '</span><span class="bar"></span><span>+' +
            fmt(limit) +
            '</span><span> · 共用色阶 · 动画示意，非执行耗时</span>'
          if (!ps[1]) status.textContent = '没有可显示的输出元素'
          else if (!flow.length) status.textContent = '悬停切片查看坐标和数值'
          else {
            const pick = flow.find((p) => p.i !== p.j) || flow[Math.floor(flow.length / 2)]
            status.textContent =
              '[' +
              ps[0].at(pick.i).join(', ') +
              ']  →  [' +
              ps[1].at(pick.j).join(', ') +
              ']  ·  ' +
              fmt(ps[0].values[pick.i])
          }
          if (hint && transform && !flow.length) hint.textContent = '切片无共同点'
          const dots = flow.map(() =>
            tag('circle', {
              r: 3.6,
              stroke: 'white',
              fill: '#6843d8',
              'stroke-width': 1.4,
              'pointer-events': 'none',
            })
          )
          const pulse = tag('circle', { r: 5, fill: '#6949db', 'pointer-events': 'none' })
          const windowScan =
            !single &&
            node.op === 'Conv' &&
            ps[0] &&
            ps[1] &&
            axes[0][1] === ts[0]?.shape.length - 1 &&
            (node.attrs?.kernel_shape || node.weightShape?.slice(2))?.length &&
            ['NOTSET', 'VALID'].includes(node.attrs?.auto_pad || 'NOTSET')
          const rowScan =
            !single &&
            ['MatMul', 'Gemm', 'Linear'].includes(node.op) &&
            !node.attrs?.transA &&
            ps[0] &&
            ps[1] &&
            ps[0].h === ps[1].h
          const region =
            windowScan || rowScan
              ? tag(
                  'rect',
                  {
                    x: 0,
                    y: 0,
                    height: sides[0].H,
                    fill: '#e49a22',
                    'fill-opacity': 0.19,
                    stroke: '#e49a22',
                    'stroke-width': 2,
                    'pointer-events': 'none',
                  },
                  sides[0].base
                )
              : null
          if (hint && windowScan) hint.textContent = '末轴感受野范围'
          if (hint && rowScan) hint.textContent = '逐行映射示意'
          const scan = tag(
            'rect',
            { y: 0, height: sides[1].H, width: 2, fill: '#7156df', 'pointer-events': 'none' },
            sides[1].base
          )
          state.paint = (t) => {
            const q = clamp((t - 0.18) / 0.78)
            sides[1].image.setAttribute('opacity', 0.12 + 0.88 * q)
            if (windowScan) {
              const a = node.attrs || {},
                K = a.kernel_shape || node.weightShape.slice(2)
              const W = ts[0].shape.at(-1),
                N = ts[1].shape.at(-1)
              const idx = Math.min(N - 1, Math.floor(N * q))
              const left = idx * (a.strides?.at(-1) ?? 1) - (a.pads?.[K.length - 1] ?? 0)
              const right = left + (K.at(-1) - 1) * (a.dilations?.at(-1) ?? 1) + 1
              region.setAttribute('x', clamp(left / W) * sides[0].W)
              region.setAttribute('width', Math.max(0, clamp(right / W) - clamp(left / W)) * sides[0].W)
            } else if (rowScan) {
              const k = Math.min(ps[0].h - 1, Math.floor(q * ps[0].h))
              region.setAttribute('width', sides[0].W)
              region.setAttribute('y', (k * sides[0].H) / ps[0].h)
              region.setAttribute('height', sides[0].H / ps[0].h)
            }
            if (region) region.setAttribute('opacity', q < 1 ? 1 : 0)
            if (rowScan) {
              scan.setAttribute('y', q * sides[1].H)
              scan.setAttribute('width', sides[1].W)
              scan.setAttribute('height', 2)
            } else scan.setAttribute('x', q * sides[1].W)
            scan.setAttribute('opacity', q > 0 && q < 1 ? 0.9 : 0)
            pulse.setAttribute('opacity', arrow && !flow.length && t < 0.86 ? 1 : 0)
            pulse.setAttribute('cx', 392 + 154 * clamp(t / 0.86))
            pulse.setAttribute('cy', 158)
            flow.forEach(({ a, b }, i) => {
              const r = clamp(t * 1.6 - (0.6 * i) / flow.length),
                f = r * r * (3 - 2 * r)
              dots[i].setAttribute('cx', a[0] + f * (b[0] - a[0]))
              dots[i].setAttribute('cy', a[1] + f * (b[1] - a[1]) - Math.sin(Math.PI * f) * 25)
              dots[i].setAttribute('opacity', r === 0 || r === 1 ? 0 : 1)
            })
          }
          state.paint(state.t)
        })
        .catch((e) => {
          if (active === state && generation === state.generation && e.name !== 'AbortError')
            status.textContent = e.message
        })
    }
    const scrub = $('#scrub'),
      replay = $('#replay')
    function stop() {
      cancelAnimationFrame(state.frame)
      state.frame = 0
      replay.textContent = '↻ 重播'
    }
    state.show = (t) => {
      state.t = clamp(t)
      state.paint(state.t)
      scrub.value = Math.round(state.t * 1000)
    }
    state.stop = stop
    scrub.oninput = () => {
      stop()
      state.show(+scrub.value / 1000)
    }
    replay.onclick = () => {
      if (state.frame) {
        stop()
        return
      }
      replay.textContent = '暂停'
      const start = performance.now()
      function animate(now) {
        if (state !== active) return
        state.show((now - start) / 2800)
        if (state.t < 1) state.frame = requestAnimationFrame(animate)
        else stop()
      }
      state.frame = requestAnimationFrame(animate)
    }
    replay.disabled = scrub.disabled = !result
    refresh()
  }
  function destroy() {
    if (!active) return
    active.controller.abort()
    cancelAnimationFrame(active.frame)
    active.host.remove()
    active = null
  }
  function progress(t) {
    if (!active || !Number.isFinite(t)) return
    active.stop()
    active.show(t)
  }
  return { mount, destroy, progress }
}
