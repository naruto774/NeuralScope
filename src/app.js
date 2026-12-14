import * as THREE from 'three'
import { parseModel, encodeModel } from './parser.js'
import { createRuntime } from './runtime.js'
import { topology } from './topology.js'
import { recognize } from './recognize.js'
import { readNetwork, spatialSpans } from './reader.js'
import { analyzeNetwork, arrangeGraph, repeatGroups } from './analysis.js'
import { makeTensorView } from './tensor.js'

let runtime
const tensorView = makeTensorView((args) => runtime.plane(args))
let report = null,
  profileData = null,
  profileForm = null,
  metric = 'macs',
  inspectorTab = 'node',
  tensorMode = false,
  foldRuns = true
const quantity = (x) =>
  x == null
    ? '—'
    : x >= 1e9
      ? (x / 1e9).toFixed(2) + ' G'
      : x >= 1e6
        ? (x / 1e6).toFixed(2) + ' M'
        : x >= 1e3
          ? (x / 1e3).toFixed(1) + ' K'
          : String(x)
const memory = (x) =>
  x == null
    ? '—'
    : x >= 1048576
      ? (x / 1048576).toFixed(2) + ' MiB'
      : x >= 1024
        ? (x / 1024).toFixed(1) + ' KiB'
        : x + ' B'
const metricText = (k, v) => (k === 'bytes' ? memory(v) : k === 'ms' ? v.toFixed(3) + ' ms' : quantity(v))
const metricNames = { params: '参数量', macs: '计算量', bytes: '输出内存', ms: 'WASM 耗时' }
function summarize(form) {
  profileForm = form
  profileData = null
  metric = 'macs'
  const findings = form && report ? report.findings : recognize(model)
  report = analyzeNetwork(model, result, findings)
  const types = Array.from(report.byType)
  const main = types
    .filter(([key, items]) => items.some((f) => f.nodes.length > 1) || key.includes('Conv'))
    .slice(0, 4)
  const lead = (main.length ? main : types.slice(0, 3)).map(
    ([key, items]) =>
      html(key) + (items.every((i) => i.confidence === '候选') ? ' (候选)' : '') + ' × ' + items.length
  )

  const total = report.total
  $('digest').hidden = false
  $('digest').innerHTML =
    '<button data-report="summary"><small>' +
    size(model.nodes.length) +
    ' 算子　·　' +
    model.inputs.length +
    ' 输入 / ' +
    model.outputs.length +
    ' 输出</small><b>' +
    (lead.join('　') || '查看模型输入与输出') +
    '</b></button>' +
    [
      ['params', '参数量 · 初始化元素', quantity(total.params)],
      ['macs', '估算 MACs', total.covered ? quantity(total.macs) : '—'],
      ['bytes', '输出累计', result ? memory(total.bytes) : '—'],
      ['ms', 'WASM 推理', '测量 →'],
    ]
      .map(
        ([k, label, num]) =>
          '<button data-report="' + k + '"><small>' + label + '</small><b>' + num + '</b></button>'
      )
      .join('')
  $('digest')
    .querySelectorAll('button')
    .forEach(
      (b) =>
        (b.onclick = () => {
          stop()
          if (b.dataset.report === 'summary') side('summary')
          else {
            metric = b.dataset.report
            side('performance')
            if (metric === 'ms' && !profileData && form) measure()
          }
        })
    )
  summaryContent()
}
function side(tab) {
  if (tab === 'performance' && tensorMode) switchTensor(false)
  const before = inspectorTab
  inspectorTab = tab
  $('panels').hidden = false
  $('reading').hidden = tab !== 'reading'
  $('summary').hidden = tab !== 'summary'
  $('performance').hidden = tab !== 'performance'
  $('info').hidden = tab !== 'node'
  for (const b of $('panels').children) b.classList.toggle('on', b.dataset.tab === tab)
  if (tab === 'performance') performanceContent()
  else if (before === 'performance' && !tensorMode && visible[index]) render()
  $('info').parentElement.scrollTop = 0
}
function focusTensor(name) {
  const node = graphIndex.producer.get(name)
  if (!node) return
  stop()
  side('node')
  jump(node)
  output = Math.max(0, visible[index].outputs.indexOf(name))
  inspect()
  render()
}
function evidenceRow(f) {
  const item = document.createElement('details')
  item.innerHTML =
    '<summary><b>' +
    html(f.type) +
    '</b><em class="' +
    (f.confidence === '高' ? 'sure' : 'maybe') +
    '">' +
    (f.confidence === '高' ? '高可信' : '候选') +
    '</em></summary><p>' +
    f.evidence.map(html).join('<br>') +
    '</p><button class="direct">定位 · ' +
    html(f.output) +
    '</button>'
  item.querySelector('button').onclick = () => focusTensor(f.output)
  return item
}
function summaryContent() {
  const root = $('summary')
  root.innerHTML =
    '<h3>输入与输出</h3><div id="ioRows"></div><h3>识别结果 <small>可展开依据</small></h3><div id="findings"></div>'

  const ios = [...model.inputs.map((x) => [x.name, '入']), ...model.outputs.map((name) => [name, '出'])]
  for (const [name, dir] of ios) {
    const b = document.createElement('button')
    b.className = 'ioRow'
    b.innerHTML =
      '<small>' +
      dir +
      '</small><strong>' +
      html(name) +
      '</strong><span>' +
      html(shape(report.dims.get(name))) +
      '</span>'
    b.title = name
    b.onclick = () => focusTensor(name)
    $('ioRows').append(b)
  }
  if (!report.findings.length) $('findings').textContent = '没有足够证据识别高级结构。可在算子视图检查原图。'
  for (const [name, instances] of report.byType) {
    const group = document.createElement('details')
    const high = instances.filter((f) => f.confidence === '高').length
    group.innerHTML =
      '<summary><strong>' +
      html(name) +
      '</strong> × ' +
      instances.length +
      '<em class="' +
      (high === instances.length ? 'sure' : 'maybe') +
      '">' +
      (high === instances.length ? '高可信' : high ? '含候选' : '候选') +
      '</em></summary>'
    group.ontoggle = () => {
      if (!group.open || group.children.length > 1) return
      const pager = document.createElement('div')
      group.append(pager)
      function display(offset) {
        pager.innerHTML = ''
        for (const [j, f] of instances.slice(offset, offset + 8).entries()) {
          const el = evidenceRow(f)
          el.querySelector('summary b').textContent =
            '#' + (offset + j + 1) + ' · ' + f.nodes.length + ' 个算子'
          el.open = j === 0
          pager.append(el)
        }
        if (instances.length > 8)
          for (const [text, page] of [
            ['上一组', offset - 8],
            ['下一组', offset + 8],
          ]) {
            if (page < 0 || page >= instances.length) continue
            const b = document.createElement('button')
            b.textContent = text
            b.onclick = () => display(page)
            pager.append(b)
          }
      }
      display(0)
    }
    $('findings').append(group)
  }
  const stats = report.total
  root.insertAdjacentHTML(
    'beforeend',
    '<p>组合模块和内部算子可重叠。候选表示结构相似，语义需要确认。</p><h3>资源摘要</h3><p>初始化张量 ' +
      memory(stats.storage) +
      ' · ' +
      size(stats.params) +
      ' 个元素<br>卷积与矩阵乘 ' +
      (stats.covered ? quantity(stats.macs) + ' MACs' : '未计量') +
      '<br>输出张量累计 ' +
      (result ? memory(stats.bytes) : '待推理') +
      '</p><button id="inspectCosts">查看资源与性能 →</button>'
  )
  $('inspectCosts').onclick = () => side('performance')
}
function addNodeDetails(n) {
  if (!report) return
  const members = n.members || [n]
  const s = report.stats(members)
  const matches = [...new Set(members.flatMap((x) => report.byNode.get(x) || []))]
  const block = document.createElement('div')
  block.className = 'nodeDetails'
  if (n.repeat) {
    const p = document.createElement('p')
    p.textContent =
      n.count + ' 组连续结构。已核对算子、属性、权重形状与组内连接。' + n.subtitle + '。双击可逐组查看。'
    block.append(p)
  }
  if (members.some((m) => model.nodes.includes(m))) {
    block.insertAdjacentHTML(
      'beforeend',
      '<div class="inlineStats"><span>参数 ' +
        quantity(s.params) +
        '</span><span>' +
        (s.covered ? quantity(s.macs) + ' MACs' : '') +
        '</span><span>' +
        (result ? memory(s.bytes) : '') +
        '</span></div>'
    )
  }
  if (matches.length) {
    const set = new Set(members)
    const match = matches.find((f) => f.nodes.every((x) => set.has(x))) || matches[0]
    const item = evidenceRow(match)
    if (!match.nodes.every((x) => set.has(x))) item.querySelector('summary b').prepend('属于 ')
    block.append(item)
  }
  $('info').querySelector('h2').after(block)
}
function performanceContent() {
  if (!tensorMode && visible[index]) render()
  const root = $('performance'),
    stat = report.total
  root.innerHTML =
    '<h3>资源与性能</h3><div class="metricTabs">' +
    Object.entries(metricNames)
      .map(
        ([k, v]) =>
          '<button data-key="' + k + '" class="' + (k === metric ? 'on' : '') + '">' + v + '</button>'
      )
      .join('') +
    '</div>'
  root.querySelectorAll('button').forEach(
    (b) =>
      (b.onclick = () => {
        metric = b.dataset.key
        performanceContent()
      })
  )
  const labels = {
    params:
      '按初始化张量名去重，含偏置和常量，无法从 ONNX 推断哪些可训练。逐算子排名显示直接引用，同一权重可被多次使用。',
    macs:
      '按本次形状估算稠密 Conv、Gemm 和 MatMul，已覆盖 ' +
      stat.covered +
      ' / ' +
      stat.eligible +
      '。按 1 MAC ≈ 2 FLOPs 折算，不含激活、归一化等开销。',
    bytes: '按形状和数据类型累加原图各算子输出，含中间结果。实际运行可能复用缓冲区，累计量不代表峰值内存。',
    ms: '浏览器 WASM 单线程，原始模型预热 2 次后测量 5 次，包含输入输出处理。此模式仅显示整体耗时。',
  }
  const value =
    metric === 'ms'
      ? profileData?.ms
      : (metric === 'bytes' && !result) || (metric === 'macs' && !stat.covered)
        ? null
        : stat[metric]
  const sub =
    metric === 'macs' && stat.covered
      ? '约 ' + quantity(2 * stat.macs) + ' FLOPs'
      : metric === 'params'
        ? memory(stat.storage)
        : metric === 'ms' && profileData
          ? '5 次均值 · ' +
            Math.min(...profileData.samplesMs).toFixed(2) +
            ' – ' +
            Math.max(...profileData.samplesMs).toFixed(2) +
            ' ms'
          : ''
  root.insertAdjacentHTML(
    'beforeend',
    '<h2>' +
      (value == null ? '待测量' : metricText(metric, value) + (metric === 'macs' ? ' MACs' : '')) +
      '</h2><strong>' +
      sub +
      '</strong><p>' +
      labels[metric] +
      '</p>'
  )
  if (metric === 'ms') {
    const b = document.createElement('button')
    b.id = 'measure'
    b.className = 'primary'
    b.textContent = !profileForm ? '先配置推理输入' : profileData ? '重新测量' : '测量 WASM 推理'
    b.onclick = () => (profileForm ? measure() : $('settings').click())
    root.append(b)
    return
  }
  const rows = report.top(metric)
  if (!rows.length) {
    root.insertAdjacentHTML('beforeend', '<p>当前没有可计量的节点。</p>')
    return
  }
  root.insertAdjacentHTML('beforeend', '<h3>原图算子 · 前 12 项</h3>')
  for (const r of rows.slice(0, 12)) {
    const el = document.createElement(r.n ? 'button' : 'div')
    el.className = 'ranking'
    const node = r.n || r
    el.title = node.name
    el.innerHTML =
      '<div><b>' +
      html(node.op) +
      '</b><span>' +
      metricText(metric, r[metric]) +
      '</span></div><small>' +
      html(node.name) +
      '</small><div class="track"><div style="width:' +
      (100 * r[metric]) / Math.max(rows[0][metric], 1e-20) +
      '%"></div></div>'
    if (r.n) el.onclick = () => focusTensor(node.outputs[0])
    root.append(el)
  }
}
async function measure() {
  if (!profileForm) return
  const b = $('measure')
  if (b) {
    b.disabled = true
    b.textContent = '正在预热与测量…'
  }
  await busy('测量原始模型推理耗时…', async () => {
    profileData = await runtime.profile(profileForm)
    $('digest').querySelector('[data-report="ms"] b').textContent = profileData.ms.toFixed(2) + ' ms'
  })
  performanceContent()
}
function switchTensor(enabled) {
  tensorMode = enabled
  $('stage').classList.toggle('tensorMode', enabled)
  $('tensorStage').hidden = !enabled
  if (!enabled) tensorView.destroy()
  setViewControls()
  if (enabled) {
    stop()
    side('node')
    mountTensor()
  } else render()
}
function mountTensor() {
  const selected = visible[index]
  if (!selected || !tensorMode) return
  const name = selected.outputs[output]
  const node = graphIndex.producer.get(name) || selected
  tensorView.mount($('tensorStage'), { node, model, result, output: name, select: focusTensor })
  if (running) tensorView.progress(0)
}

let reading, guideScope
const isGuide = () => !!guideScope && scope === guideScope
const dimText = (name) => shape(report.dims.get(name))
function openReading(pick) {
  if (tensorMode) switchTensor(false)
  reading = readNetwork(model, report)
  reading.spans = spatialSpans(model, report)
  guideScope = {
    name: '数据导读',
    members: reading.stages.map((s, i) => {
      const n = graphIndex.group(s.nodes, s.title, { stageData: s, color: [0, 2, 1, 4, 5, 3][i % 6] })
      n.inputs = s.inputs
      if (n.outputs.includes(s.output)) n.outputs = [s.output, ...n.outputs.filter((x) => x !== s.output)]
      if (!n.outputs.length && s.output) n.outputs = [s.output]
      n.shapes = n.outputs.map((x) => report.dims.get(x))
      n.subtitle = s.projection?.flow || dimText(n.outputs[0])
      if (s.projection) {
        const layer = s.nodes.find((op) => op.op === 'Gemm' || op.op === 'MatMul')
        const module = layer.name.split('/').filter(Boolean).at(-2)
        if (module) n.display = s.title + ' · ' + module
      }
      if (s.normalization) {
        n.display = '输入归一化'
        n.subtitle = 'Normalization'
      }
      return n
    }),
  }
  if (guideScope.members.length && (location.hash === '#guide' || groups.length > 12))
    startGuide(guideScope.members[0])
  else {
    show(null, 0, pick)
    side('reading')
    readPanel()
  }
}
function startGuide(target) {
  if (!guideScope?.members.length) return
  stop()
  if (tensorMode) switchTensor(false)
  const current = target || visible[index]
  const raw = graphIndex.producer.get(current?.outputs[output])
  const i = Math.max(
    0,
    guideScope.members.findIndex((g) => g === current || g.members.includes(raw))
  )
  show(guideScope, Math.floor(i / pageSize), i % pageSize)
}
function drawJourney() {
  const box = $('journey')
  box.replaceChildren()
  for (const [i, n] of guideScope.members.entries()) {
    const b = document.createElement('button')
    b.className = n === visible[index] ? 'selected' : ''
    b.innerHTML =
      '<b>' +
      String(i + 1).padStart(2, '0') +
      '</b> ' +
      html(n.display || n.name) +
      '<small>' +
      html(n.subtitle) +
      '</small>'
    b.title = n.name + ' · ' + n.subtitle
    b.onclick = () => {
      stop()
      seek(i)
    }
    box.append(b)
  }
  box.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
function readPanel() {
  const root = $('reading'),
    p = reading.purpose
  root.replaceChildren()
  const create = (tag, text, parent = root, cls = '') => {
    const el = document.createElement(tag)
    el.textContent = text
    el.className = cls
    parent.append(el)
    return el
  }
  const button = (label, action, parent = root, cls = '') => {
    const b = create('button', label, parent, cls)
    b.onclick = () => {
      stop()
      action()
    }
    return b
  }
  const locate = (item, parent) => {
    const operators = [...new Set(item.nodes.map((n) => n.op))].join(' · ')
    create('small', operators, parent, 'ops')
    const name = item.output
    if (graphIndex.producer.has(name))
      button('定位依据  →  ' + name, () => focusTensor(name), parent, 'direct')
  }
  const active = isGuide() && !tensorMode ? visible[index] : null
  if (active) {
    const s = active.stageData,
      i = guideScope.members.indexOf(active)
    create(
      'span',
      '阶段 ' + (i + 1) + ' / ' + guideScope.members.length + '　·　' + s.nodes.length + ' 个算子',
      root,
      'tag'
    )
    create('h2', s.title)
    create('p', s.description)
    const r = reading.spans.get(active.outputs[0])
    if (r?.layers) {
      const d = create('details', '', root, 'field')
      create('summary', '理论感受野 · ' + r.span.join(' × '), d)
      create(
        'p',
        '从 ' +
          r.input +
          ' 沿可追踪的最长卷积或池化路径计算，累计步距 ' +
          r.step.join(' × ') +
          '。跨度包括填充区域，实际有效输入受边界限制。多路合并仅报告单条路径。',
        d
      )
    }
    const changes = s.nodes.filter(
      (n) =>
        [
          'Conv',
          'Gemm',
          'MatMul',
          'Concat',
          'MaxPool',
          'AveragePool',
          'GlobalAveragePool',
          'Flatten',
          'Transpose',
          'Reshape',
        ].includes(n.op) && dimText(n.allInputs[0]) !== dimText(n.outputs[0])
    )
    if (changes.length) {
      const d = create('details', '', root, 'field')
      create('summary', '维度变化 · ' + changes.length + ' 处', d)
      for (const n of changes) {
        const b = button(
          n.op + '　' + dimText(n.outputs[0]),
          () => focusTensor(n.outputs[0]),
          d,
          'shapeChange'
        )
        b.title = dimText(n.allInputs[0]) + ' → ' + dimText(n.outputs[0])
      }
    }
    const data = create('div', '', root, 'pathData')
    for (const [label, names] of [
      ['入', active.inputs],
      ['出', active.outputs],
    ]) {
      for (const x of names.slice(0, 3)) {
        const b = button('', () => focusTensor(x), data, 'ioRow')
        create('small', label, b)
        create('strong', x, b)
        create('span', dimText(x), b)
        b.title = x
      }
      if (names.length > 3)
        button(
          '查看全部 ' + names.length + ' 个' + (label === '入' ? '输入' : '输出'),
          () => side('node'),
          data
        )
    }
    const nav = create('div', '', root, 'readNav')
    button('展开算子', () => openNode(active), nav)
    button(
      result ? '查看张量' : '运行推理',
      () => (result ? switchTensor(true) : $('settings').click()),
      nav,
      'primary'
    )
    create('h3', '模型解读')
  }
  create('span', p.confidence, root, 'badge')
  create('h2', p.title)
  create('p', p.description)

  if (!active && guideScope.members.length) {
    button(
      '开始导读　·　' + guideScope.members.length + ' 阶段　→',
      () => startGuide(guideScope.members[0]),
      root,
      'primary'
    )
  }
  create('h3', '设计特点')
  for (const item of reading.insights) {
    const d = create('details', '')
    create('summary', item.title, d)
    create('p', item.description, d)
    locate(item, d)
  }
  if (!reading.insights.length) create('p', '暂无足够证据识别特定设计。可从算子与输入输出开始检查。')
  create('h3', '输入与输出')
  for (const name of [...model.inputs.map((t) => t.name), ...model.outputs]) {
    const b = button('', () => focusTensor(name), root, 'ioRow')
    create('small', model.outputs.includes(name) ? '出' : '入', b)
    create('strong', name, b)
    create('span', dimText(name), b)
  }
  create(
    'p',
    '离线规则分析 · 根据拓扑、算子与张量形状归纳。阶段顺序用于阅读，并行依赖以连线为准。用途和训练目标需结合模型资料确认。'
  )
}

const $ = (id) => document.getElementById(id)
const html = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )
const shape = (a) => (a == null ? '动态' : a.length ? a.map((z) => z ?? '?').join(' × ') : '标量')
const fmt = (n) => (n == null ? '非有限 / 空' : Number(n.toPrecision(6)).toString())
const size = (x) => x.toLocaleString('en-US')
const colors = ['#488bea', '#0cae9a', '#8062e2', '#d88724', '#4265ae', '#bd64ac']
let fullLinks = false
let model,
  result,
  all = [],
  groups = [],
  visible = [],
  scope = null,
  page = 0,
  index = 0,
  output = 0,
  kind = '',
  running = false,
  raf,
  phase = 1,
  last,
  timeout
let pitch = 0.27,
  yaw = 0.44,
  zoom = 1,
  panX = 0,
  panY = 0,
  flat = false
const pageSize = 12
// Three projections of the same inference. Tensor names bridge the views.
let mode = 'architecture',
  rawScope,
  executionScope
function changeView(next) {
  if (!model) return
  if (next === 'guide') {
    startGuide()
    return
  }
  if (next === 'tensor') {
    switchTensor(true)
    return
  }
  if (tensorMode) {
    switchTensor(false)
    if ((isGuide() ? 'guide' : scope && scope !== executionScope ? 'operators' : mode) === next) return
  }
  const old = visible[index],
    name = old?.outputs[output]
  stop()
  const node = all.find((n) => n.outputs.includes(name)) || old?.members?.[0] || old
  if (next === 'operators') {
    jump(node?.op === 'Input' ? model.nodes.find((n) => n.inputs.includes(name)) || model.nodes[0] : node)
    if (visible[index].outputs.includes(name)) {
      output = visible[index].outputs.indexOf(name)
      inspect()
      render()
    }
    return
  }
  if (next === 'execution') {
    mode = next
    selectExecution(node)
  } else {
    mode = next
    stack = []
    groups = grouped(null)
    const preferred = groups.findIndex((g) => g === node || g.members?.includes(node))
    show(null, 0, Math.max(0, preferred))
  }
  if (name && visible[index].outputs.includes(name) && !visible[index].expandable) {
    output = visible[index].outputs.indexOf(name)
    inspect()
    render()
  }
}
function setViewControls() {
  $('views').hidden = !model
  $('views').querySelector('[data-view=guide]').hidden = !guideScope?.members.length
  $('stage').classList.toggle('guided', isGuide() && !tensorMode)
  $('journey').hidden = !isGuide() || tensorMode
  $('repeatToggle').hidden = !!scope || (!groups.some((n) => n.repeat) && !possibleRepeat)
  $('repeatToggle').textContent = foldRuns ? '展开重复' : '折叠重复'
  for (const b of $('views').children)
    b.classList.toggle(
      'chosen',
      b.dataset.view ===
        (tensorMode ? 'tensor' : isGuide() ? 'guide' : scope && scope !== executionScope ? 'operators' : mode)
    )
  $('home').hidden = scope === executionScope || (!scope && !stack.length)
  $('fold').hidden = scope !== executionScope || !graphIndex.patterns.length
  $('fold').textContent = (fold ? '✓ ' : '') + 'GELU × ' + graphIndex.patterns.length
  $('fold').classList.toggle('chosen', fold)
  $('fold').title = fold ? '显示原始计算链' : '折叠精确 GELU 计算链'
  if (!scope && stack.length)
    $('crumb').textContent = stack.map((v) => v.n.name).join(' / ') + ' · ' + $('crumb').textContent
}
$('views').onclick = (e) => {
  if (e.target.dataset.view) changeView(e.target.dataset.view)
}
// Generic ONNX navigation. Keep semantic containers separate from executable ops.
let graphIndex,
  stack = [],
  edges,
  fold = true
const temporal = (d) =>
  typeof d === 'string' &&
  /^(t|time|frames?|seq(_?len(gth)?)?|time_steps?|sequence_length|audio_length)$/i.test(d)
function axisSetup() {
  $('fields')
    .querySelectorAll('.row')
    .forEach((row, i) => {
      const dims = model.inputs[i].shape
      if (!dims) return
      const axes = document.createElement('div')
      axes.className = 'dims'
      dims.forEach((d, j) => {
        const fixed = Number.isInteger(d),
          label = document.createElement('label')
        label.textContent = typeof d === 'string' ? d : '轴 ' + j
        const el = document.createElement('input')
        el.type = 'number'
        el.min = '0'
        el.step = '1'
        el.required = true
        el.value = fixed ? d : temporal(d) ? 32 : 1
        el.readOnly = fixed
        el.dataset.axis = j
        if (typeof d === 'string') {
          el.dataset.symbol = d
          el.oninput = () => {
            for (const other of $('fields').querySelectorAll('[data-symbol]'))
              if (other.dataset.symbol === d) other.value = el.value
          }
        }
        label.append(el)
        axes.append(label)
        if (temporal(d))
          for (const length of [32, 64]) {
            const b = document.createElement('button')
            b.type = 'button'
            b.textContent = length
            b.onclick = () => {
              el.value = length
              el.oninput()
            }
            label.append(b)
          }
      })
      row.querySelector('input').hidden = true
      row.before(axes)
      if (dims.some(temporal)) row.querySelector('select').value = 'random'
    })
}
let possibleRepeat = false
function grouped(parent) {
  if (parent?.repeat) {
    possibleRepeat = false
    return parent.repeat
  }
  const items = graphIndex.children(parent)
  const collapsed = repeatGroups(items, graphIndex, model, report.findings)
  possibleRepeat = collapsed.some((n) => n.repeat)
  return foldRuns ? collapsed : items
}
$('repeatToggle').onclick = () => {
  stop()
  foldRuns = !foldRuns
  const target = visible[index],
    child = target.repeat?.[0] || target
  groups = grouped(stack.at(-1)?.n)
  const pick = groups.findIndex(
    (x) => x.outputs.includes(child.outputs[0]) || x.repeat?.some((y) => y.outputs.includes(child.outputs[0]))
  )
  show(null, 0, Math.max(0, pick))
}
$('panels').onclick = (e) => {
  if (e.target.dataset.tab) {
    stop()
    side(e.target.dataset.tab)
    if (e.target.dataset.tab === 'reading') readPanel()
  }
}
function openNode(n) {
  if (n.stageData) {
    show(n)
    return
  }
  if (n.expandable) {
    const parentRepeat = possibleRepeat
    const next = grouped(n)
    if (!next.length) return
    stack.push({ groups, n, possibleRepeat: parentRepeat, foldRuns })
    groups = next
    mode = 'architecture'
    show(
      null,
      0,
      Math.max(
        0,
        next.findIndex((a) => a.op !== 'Boundary')
      )
    )
  } else if (n.members?.length) show(n)
  else if (n.endpoint || n.op === 'Boundary') jump(graphIndex.producer.get(n.outputs[0]))
}
function goUp() {
  if (scope?.stageData) {
    startGuide(scope)
    return
  }
  if (isGuide()) {
    changeView('architecture')
    return
  }
  if (!scope && stack.length) {
    const prev = stack.pop()
    groups = prev.groups
    possibleRepeat = prev.possibleRepeat
    foldRuns = prev.foldRuns
    show(null, 0, groups.indexOf(prev.n))
  } else changeView(mode)
}
function selectExecution(node) {
  const list = executionScope.members
  let i = list.findIndex((n) => n === node || n.members?.includes(node))
  if (i < 0) i = list.findIndex((n) => n.inputs.some((t) => node?.outputs?.includes(t)))
  i = Math.max(0, i)
  show(executionScope, Math.floor(i / pageSize), i % pageSize)
}
$('fold').onclick = () => {
  const prev = visible[index]
  fold = !fold
  executionScope.members = graphIndex.execute(fold)
  selectExecution(prev.members?.at(-1) || prev)
}
function ports(i) {
  if (!edges) return []
  const list = scope?.members || groups,
    step = list.indexOf(visible[i]),
    incoming = edges.incoming[step],
    outgoing = edges.outgoing[step]
  if (!incoming) return []
  const result = []
  for (const [set, arrow] of [
    [incoming, '←'],
    [outgoing, '→'],
  ]) {
    for (const j of set) {
      const other = list[j],
        off = !visible.includes(other),
        branch =
          (off && (other.endpoint || visible[i].endpoint)) ||
          set.size > 1 ||
          (arrow === '←' ? edges.outgoing : edges.incoming)[j].size > 1
      if (!branch && !off) continue
      result.push({
        j,
        off,
        arrow,
        branch,
        text: arrow + (off ? ' P' + (Math.floor(j / pageSize) + 1) + ' · ' : ' ') + nameOf(other),
      })
    }
  }
  return result
}
function portButtons(idx, container, brief) {
  const links = ports(idx)
  if (!links.length) return
  const box = document.createElement('div')
  box.className = brief ? 'jumpTag' : 'neighbors'
  const shown = brief ? links.filter((l) => l.off && l.branch).slice(0, 1) : links
  for (const item of shown) {
    const b = document.createElement('button')
    b.textContent = item.text
    b.title = '跳转至 ' + item.text
    b.type = 'button'
    b.onpointerdown = (e) => e.stopPropagation()
    b.onclick = (e) => {
      e.stopPropagation()
      stop()
      seek(item.j)
    }
    box.append(b)
  }
  if (shown.length) container.append(box)
}
function semanticInfo(n, data) {
  const p = $('info').querySelector('p')
  if (n.endpoint)
    p.textContent =
      (n.subtitle === 'Graph Output' ? '图输出' : '模块输出') +
      ' · ' +
      (graphIndex.producer.get(n.outputs[0])?.name || n.name)
  if (n.stageData) p.textContent = n.stageData.description
  if (n.expandable) {
    p.textContent = n.path.join(' / ') + '　·　' + n.subtitle + '　·　' + n.outputs.length + ' 个边界输出'
  } else if (n.fused) p.textContent = '精确 GELU · 0.5 x (1 + erf(x / √2)) · 仅合并显示'
  if (data.attrs && (!n.members || n.members.length === 1)) {
    const details = Object.entries(data.attrs)
      .map(([k, v]) => k + '=' + (typeof v === 'number' ? fmt(v) : JSON.stringify(v)))
      .join(' · ')
    if (details) {
      const el = document.createElement('small')
      el.textContent = details
      p.after(el)
    }
  }
  if (n.spec) p.textContent += ' · Exp 与 Clip 得到幅度，Cos 与 Sin 输出相位的两个分量。'
  if (n.stacked && !n.repeat) p.textContent += ' · 每片显示一个残差汇合点。下方为最终边界张量。'
  const box = document.createElement('div')
  portButtons(index, box, false)
  p.after(box)
}
function timeLength() {
  if (!result) return
  for (const x of model.inputs) {
    const i = x.shape?.findIndex(temporal)
    if (i >= 0) return tensor(x.name)?.shape[i]
  }
}
function matrixPlane(name, t) {
  const cv = $('heat'),
    dims = t.shape
  if (!cv || !t.count || dims.length < 2 || dims.some((d) => d <= 0)) return
  const controls = document.createElement('div')
  controls.className = 'axes'
  cv.before(controls)
  const status = cv.nextElementSibling.nextElementSibling
  const nontrivial = dims.flatMap((d, i) => (d > 1 ? [i] : []))
  const T = timeLength()
  const times = nontrivial.filter((i) => dims[i] === T)
  let col = times.length === 1 ? times[0] : dims.length - 1
  let row = nontrivial.filter((i) => i !== col).at(-1) ?? (col === 0 ? 1 : col - 1)
  let indices = dims.map(() => 0),
    serial = 0
  function build() {
    controls.innerHTML = ''
    const opts = dims.map((d, i) => '<option value="' + i + '">' + i + ' · ' + d + '</option>').join('')
    for (const [text, axis] of [
      ['行', row],
      ['列', col],
    ]) {
      const label = document.createElement('label')
      label.textContent = text
      const sel = document.createElement('select')
      sel.innerHTML = opts
      sel.value = axis
      sel.onchange = () => {
        const k = +sel.value
        if (text === '行') {
          if (k === col) col = row
          row = k
        } else {
          if (k === row) row = col
          col = k
        }
        build()
      }
      label.append(sel)
      controls.append(label)
    }
    dims.forEach((d, i) => {
      if (i === row || i === col || d === 1) return
      const label = document.createElement('label')
      label.textContent = '轴 ' + i
      const el = document.createElement('input')
      el.type = 'number'
      el.min = 0
      el.max = d - 1
      el.value = indices[i]
      el.onchange = () => {
        if (el.checkValidity()) {
          indices[i] = +el.value
          load()
        }
      }
      label.append(el)
      controls.append(label)
    })
    load()
  }
  async function load() {
    const id = ++serial
    cv.style.visibility = 'hidden'
    status.textContent = '读取张量切片…'
    try {
      const a = await runtime.plane({ id: model.id, runId: result.runId, name, row, col, indices })
      if (id !== serial || !cv.isConnected) return
      const { rows: h, cols: w, values, rowIndices, colIndices } = a
      const ctx = cv.getContext('2d'),
        small = w * h <= 16,
        px = small ? 64 : 1
      cv.width = w * px
      cv.height = h * px
      cv.style.cssText =
        'width:100%;height:' + Math.min(236, Math.max(74, (h * 275) / w)) + 'px;image-rendering:pixelated'
      const limit = Math.max(Math.abs(t.min), Math.abs(t.max), 1e-10)
      values.forEach((v, i) => {
        ctx.fillStyle = colorValue(t, v)
        ctx.fillRect((i % w) * px, Math.floor(i / w) * px, small ? 61 : 1, small ? 61 : 1)
        if (small) {
          ctx.textAlign = 'center'
          ctx.fillStyle = Math.abs(v) > 0.65 * limit ? 'white' : '#233354'
          ctx.font = 'bold 10px Arial'
          ctx.fillText(
            v == null ? 'NaN' : Number(v.toPrecision(4)),
            (i % w) * 64 + 30,
            Math.floor(i / w) * 64 + 34,
            55
          )
        }
      })
      function read(y, x) {
        const pos = indices.slice()
        pos[row] = rowIndices[y]
        pos[col] = colIndices[x]
        $('value').textContent = '[' + pos.join(', ') + ']  ' + fmt(values[y * w + x])
      }
      read(0, 0)
      cv.onpointermove = (e) =>
        read(
          Math.min(h - 1, Math.floor((e.offsetY / cv.clientHeight) * h)),
          Math.min(w - 1, Math.floor((e.offsetX / cv.clientWidth) * w))
        )
      status.textContent =
        (times.length === 1 && times[0] === col ? '横向 T（按长度推断） · ' : '') +
        h +
        ' × ' +
        w +
        (h < dims[row] || w < dims[col] ? ' 等距抽样' : ' 原始切片') +
        ' · 蓝负紫正 · 全量统计'
    } catch (e) {
      if (id === serial && cv.isConnected) status.textContent = e.message
    }
  }
  build()
}

function paintTransport() {
  $('play').classList.toggle('playing', running)
  $('play').setAttribute('aria-label', running ? '暂停' : '播放')
}
function stop() {
  running = false
  cancelAnimationFrame(raf)
  paintTransport()
}
function note(msg) {
  clearTimeout(timeout)
  $('note').textContent = msg
  if (msg) timeout = setTimeout(() => ($('note').textContent = ''), 12000)
}
async function busy(label, fn) {
  stop()
  document.body.classList.add('busy')
  note(label)
  await new Promise((resolve) => setTimeout(resolve, 20))
  try {
    await fn()
    note('')
  } catch (e) {
    note(e.message)
    $('problem').textContent = e.message
  } finally {
    document.body.classList.remove('busy')
  }
}
function accept(m, name) {
  if (tensorMode) {
    tensorMode = false
    tensorView.destroy()
    $('stage').classList.remove('tensorMode')
    $('tensorStage').hidden = true
  }
  model = m
  result = null
  kind = ''
  $('filename').textContent = name
  $('filename').title = name
  $('settings').disabled = false
  $('intro').hidden = true
  $('file').value = ''
  $('npz').value = ''
  $('search').value = ''
  $('matches').innerHTML = ''
  $('problem').textContent = ''
  $('fields').innerHTML = m.inputs
    .map(({ name, shape: s, dtype }, i) => {
      return (
        '<hr><b>' +
        html(name) +
        '</b><small>　' +
        html(dtype) +
        ' · ' +
        html(shape(s)) +
        '</small><div class="row"><input aria-label="输入形状" value="' +
        (s || []).map((d) => (Number.isInteger(d) ? d : 1)).join(',') +
        '"><select><option value="zero">全零</option><option value="one">全一</option><option value="random">随机 · 种子 42</option><option value="custom">自定义数值</option></select></div><textarea placeholder="扁平 JSON 数组，如 [0.1, 0.2]" hidden></textarea>'
      )
    })
    .join('')
  $('fields')
    .querySelectorAll('select')
    .forEach((s) => (s.onchange = () => (s.parentNode.nextElementSibling.hidden = s.value !== 'custom')))
  axisSetup()
  buildGroups()
  mode = 'architecture'
  stack = []
  fold = true
  foldRuns = true
  possibleRepeat = false
  summarize(null)
  graphIndex = topology(m, all, report.findings)
  groups = grouped(null)
  rawScope = { members: model.nodes, name: 'ONNX' }
  executionScope = { name: '执行顺序', members: graphIndex.execute(fold) }
  openReading(0)
}
function upload(file) {
  if (!file || document.body.classList.contains('busy')) return
  $('file').value = ''
  busy('正在浏览器中解析 ONNX…', async () => {
    if (file.size > 256 * 1024 * 1024) throw Error('文件过大。网页版支持 256 MiB 以内的 ONNX。')
    const parsed = parseModel(new Uint8Array(await file.arrayBuffer()))
    if (!parsed.model.nodes.length) throw Error('模型没有可展示的算子。')
    const next = createRuntime(parsed, encodeModel)
    await runtime?.dispose()
    runtime = next
    accept(parsed.model, file.name)
    $('config').showModal()
  })
}
async function run(spec, source, file) {
  const f = new FormData()
  f.append('id', model.id)
  f.append('inputs', JSON.stringify(spec))
  if (file) f.append('file', file)
  const res = await runtime.run(f)
  result = res
  kind = source
  summarize(f)
  $('config').close()
  mode = 'architecture'
  groups = grouped(null)
  stack = []
  openReading(groups.some((g) => g.expandable) ? groups.findIndex((g) => g.expandable) : groups.length - 1)
}
$('file').onchange = (e) => upload(e.target.files[0])
$('readOnly').onclick = () => $('config').close()
$('start').onclick = $('choose').onclick = () => $('file').click()
document.ondragover = (e) => e.preventDefault()
document.ondrop = (e) => {
  e.preventDefault()
  if (!$('config').open && !document.body.classList.contains('busy')) upload(e.dataTransfer.files[0])
}
$('settings').onclick = () => {
  stop()
  $('problem').textContent = ''
  $('config').showModal()
}
$('cancel').onclick = () => $('config').close()
$('form').onsubmit = (e) => {
  e.preventDefault()
  $('run').disabled = true
  $('problem').textContent = '正在浏览器中推理，首次使用会加载约 15 MB 的 WASM 运行库…'
  busy('采集中间输出…', async () => {
    const f = $('npz').files[0],
      spec = Object.create(null)
    $('fields')
      .querySelectorAll('.row')
      .forEach((row, i) => {
        const s = row.querySelector('input').value.trim(),
          fill = row.querySelector('select').value
        const x = { shape: s ? s.split(/[, ×x]+/).map(Number) : [], fill }
        if (model.inputs[i].shape)
          x.shape = Array.from(row.previousElementSibling.querySelectorAll('input'), (e) => +e.value)
        if (fill === 'custom') {
          x.data = JSON.parse(row.nextElementSibling.value)
          if (!Array.isArray(x.data) || !x.data.every(Number.isFinite)) throw Error('请填写扁平数值数组')
        }
        spec[model.inputs[i].name] = x
      })
    await run(spec, f ? 'NPZ 输入' : Object.values(spec).some((x) => x.data) ? '手动配置' : '生成输入', f)
  }).finally(() => ($('run').disabled = false))
}
function buildGroups() {
  const inputs = model.inputs.map((x) => ({
    name: x.name,
    op: 'Input',
    inputs: [],
    outputs: [x.name],
    shapes: [x.shape],
    params: 0,
  }))
  all = [...inputs, ...model.nodes]
  all.forEach((n, i) => (n.order = i))
}
function colorOf(n) {
  return n.op === 'Input'
    ? 0
    : n.outputs.some((t) => model.outputs.includes(t))
      ? 4
      : /Softmax|Gather|Cast|Clip/.test(n.op)
        ? 3
        : /Gemm|MatMul|Conv|Attention/.test(n.op)
          ? 2
          : 1
}
function nameOf(n) {
  if (n.display) return n.display
  return n.endpoint || n.op === 'Boundary' || n.op === 'Input' || n.members ? n.name : n.op
}
function tensor(name) {
  return result && Object.hasOwn(result.tensors, name) ? result.tensors[name] : null
}
function show(group, pg = 0, pick = 0) {
  stop()
  scope = group
  page = pg
  index = pick
  phase = 1
  output = 0
  const list = scope ? scope.members : groups
  if (!scope && list.length > 18) {
    page = Math.floor(pick / pageSize)
    index = pick % pageSize
  }
  visible = scope || list.length > 18 ? list.slice(page * pageSize, page * pageSize + pageSize) : list
  $('prevPg').hidden = $('nextPg').hidden = list.length <= (scope ? pageSize : 18)
  $('prevPg').disabled = !page
  $('nextPg').disabled = (page + 1) * pageSize >= list.length
  $('crumb').textContent =
    (scope ? scope.name + '  /  ' : '') +
    ($('nextPg').hidden
      ? list.length + ' 个节点'
      : page + 1 + ' / ' + Math.ceil(list.length / pageSize) + ' 页')
  $('meta').textContent = isGuide()
    ? result
      ? kind + ' · 阶段回放'
      : '结构导读 · 未运行推理'
    : result
      ? kind + '　·　' + '按拓扑顺序回放'
      : '结构预览'
  $('time').max = list.length - 1
  zoom = 1
  panX = panY = 0
  edges = graphIndex.adjacency(list)
  setViewControls()
  layout()
  select(index)
}
function jump(n) {
  if (!n) return
  const i = model.nodes.indexOf(n)
  if (i < 0) {
    mode = 'architecture'
    {
      groups = grouped(null)
      stack = []
    }
    show(null, 0, Math.max(0, groups.indexOf(n)))
    return
  }
  show(rawScope, Math.floor(i / pageSize), i % pageSize)
}
function fillProgress() {
  const t = $('time')
  t.style.setProperty('--progress', (100 * Number(t.value)) / Math.max(1, Number(t.max)) + '%')
}
function select(i, animate = false) {
  side('node')
  $('info').parentElement.scrollTop = 0
  index = i
  output = 0
  phase = animate ? 0 : 1
  const n = visible[i]
  if (!n) return
  const list = scope ? scope.members : groups
  $('time').value = list.indexOf(n)
  fillProgress()
  $('counter').textContent = +$('time').value + 1 + ' / ' + list.length
  $('step').textContent = nameOf(n)
  inspect()
  render()
  if (isGuide() && !tensorMode) {
    side('reading')
    readPanel()
    drawJourney()
  }
}
function seek(i, animate = false) {
  const list = scope ? scope.members : groups
  i = Math.min(list.length - 1, Math.max(0, i))
  if (!visible.includes(list[i])) {
    const was = running
    show(scope, Math.floor(i / pageSize), scope ? i % pageSize : i)
    running = was
    paintTransport()
  }
  select(visible.indexOf(list[i]), animate)
}
function inspect() {
  const n = visible[index],
    g = n.members,
    nm = n.outputs[output],
    t = tensor(nm)
  const data = g?.find((a) => a.outputs.includes(nm)) || n
  $('info').innerHTML =
    '<span class="' +
    (result ? 'badge' : 'tag') +
    '">' +
    (result ? 'ORT · 真实张量' : '尚未推理') +
    '</span><h2>' +
    html(nameOf(n)) +
    '</h2><p>' +
    html(g ? g.length + ' 个节点 · ' + g[0].name + ' … ' + g.at(-1).name : n.name) +
    '</p>' +
    (n.expandable || g?.length > 1
      ? '<button id="enter">展开 ' + (n.expandable ? '子模块' : g.length + ' 个算子') + '　→</button>'
      : '') +
    '<hr><strong>输出张量</strong><p>' +
    html(nm || '无输出') +
    '</p>' +
    (n.outputs.length > 1
      ? '<select id="out">' +
        n.outputs
          .map(
            (x, i) =>
              '<option value="' + i + '" ' + (i === output ? 'selected' : '') + '>' + html(x) + '</option>'
          )
          .join('') +
        '</select>'
      : '') +
    '<p>' +
    html(shape(t?.shape || data.shapes?.[data.outputs.indexOf(nm)])) +
    '　' +
    html(t?.dtype || '') +
    '</p>' +
    (t
      ? '<canvas id="heat"></canvas><div id="value"></div><p>蓝负　紫正　橙色非有限值<br>' +
        size(t.count) +
        ' 元素 · ' +
        (t.count === t.values.length ? '全部显示' : '等距抽样 ' + t.values.length + ' 项') +
        ' · 统计使用全量</p><div class="stats">' +
        ['mean', 'std', 'min', 'max']
          .map(
            (k, i) =>
              '<div><small>' + ['均值', '标准差', '最小值', '最大值'][i] + '</small>' + fmt(t[k]) + '</div>'
          )
          .join('') +
        '</div>'
      : '') +
    '<div id="compare"></div><hr><strong>模型输出</strong><div id="endpoints"></div><hr><strong>直接输入</strong><div id="sources"></div><p>按图中拓扑顺序回放，动画时长不代表算子耗时。双击分组展开，搜索可定位原始算子。</p>'
  if ($('enter')) $('enter').onclick = () => openNode(n)
  semanticInfo(n, data)
  addNodeDetails(n)
  if ($('out'))
    $('out').onchange = (e) => {
      stop()
      output = +e.target.value
      phase = 1
      inspect()
      render()
    }
  function links(names, el) {
    for (const name of names) {
      const a = all.find((x) => x.outputs.includes(name))
      if (!a) continue
      const b = document.createElement('button')
      b.textContent = name
      b.onclick = () => {
        jump(a)
        output = a.outputs.indexOf(name)
        inspect()
        render()
      }
      $(el).append(b)
    }
  }
  links(model.outputs, 'endpoints')
  links(n.inputs, 'sources')
  if (t && t.values.length) {
    const ins = n.inputs.filter((x) => tensor(x)?.count)
    if (ins.length) {
      $('compare').innerHTML =
        '<hr><strong>输入 → 输出</strong><p>两行共用色阶 · 各取最多 32 个等距样本</p><select id="source">' +
        ins.map((x, i) => '<option value="' + i + '">' + html(x) + '</option>').join('') +
        '</select><div id="bands"></div>'
      function compare() {
        const a = tensor(ins[+$('source').value])
        const ref = { min: Math.min(a.min, t.min), max: Math.max(a.max, t.max) }
        $('bands').innerHTML = [a, t]
          .map((z, k) => {
            const l = Math.min(32, z.values.length)
            return (
              '<small>' +
              (k ? '输出' : '输入') +
              ' · ' +
              html(shape(z.shape)) +
              '</small><div class="band">' +
              Array.from({ length: l }, (_, i) => {
                let val = z.values[Math.floor((i * (z.values.length - 1)) / Math.max(1, l - 1))]
                return '<i title="' + fmt(val) + '" style="background:' + colorValue(ref, val) + '"></i>'
              }).join('') +
              '</div>'
            )
          })
          .join('')
      }
      $('source').onchange = compare
      compare()
    }
    if (t.shape.length >= 2) {
      matrixPlane(nm, t)
      return
    }
    const cv = $('heat'),
      ctx = cv.getContext('2d'),
      w = Math.ceil(Math.sqrt(t.values.length)),
      h = Math.ceil(t.values.length / w)
    cv.width = w * 64
    cv.height = h * 64
    if (t.values.length <= 16)
      cv.style.cssText = 'width:min(100%, ' + Math.min(288, w * 69) + 'px);display:block;margin:14px auto 0'
    t.values.forEach((v, i) => {
      ctx.fillStyle = colorValue(t, v)
      ctx.fillRect((i % w) * 64, Math.floor(i / w) * 64, 61, 61)
      if (t.count <= 16) {
        ctx.textAlign = 'center'
        ctx.fillStyle = Math.abs(v) > 0.65 * Math.max(Math.abs(t.min), Math.abs(t.max)) ? 'white' : '#233354'
        ctx.font = 'bold 11px Arial'
        ctx.fillText(
          v == null ? 'NaN' : Number(v.toPrecision(4)),
          (i % w) * 64 + 30,
          Math.floor(i / w) * 64 + 34,
          54
        )
      }
    })
    const read = (i) => {
      if (i < t.values.length)
        $('value').textContent =
          '[' + Math.floor((i * (t.count - 1)) / Math.max(1, t.values.length - 1)) + ']  ' + fmt(t.values[i])
    }
    read(0)
    cv.onpointermove = (e) =>
      read(Math.floor((e.offsetY / cv.clientHeight) * h) * w + Math.floor((e.offsetX / cv.clientWidth) * w))
  }
}
function colorValue(t, v) {
  if (v == null) return '#de8325'
  let q = Math.min(1, Math.abs(v) / Math.max(Math.abs(t.min), Math.abs(t.max), 1e-12))
  return 'hsl(' + (v < 0 ? 201 : 252) + ',62%,' + (95 - q * 52) + '%)'
}
// Orthographic camera. A single instanced mesh contains the sampled activations.
let metricColors = null
let gapForEdges = 207,
  renderer,
  scene,
  camera,
  world,
  cells,
  positions = [],
  wires = [],
  plane = [],
  factor = 1
try {
  renderer = new THREE.WebGLRenderer({ canvas: $('gl'), alpha: true, antialias: true })
  renderer.setPixelRatio(Math.min(2, devicePixelRatio))
  scene = new THREE.Scene()
  camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 5000)
  camera.position.z = 2000
  world = new THREE.Group()
  scene.add(world)
  scene.add(new THREE.HemisphereLight(0xffffff, 0xc4cdff, 2.2))
  const sun = new THREE.DirectionalLight(0xffffff, 1.8)
  sun.position.set(4, 6, 7)
  scene.add(sun)
} catch (e) {
  renderer = null
  flat = true
  $('flat').disabled = true
  $('flat').textContent = '2D 兼容模式'
}
function layout() {
  const producers = new Map(),
    levels = []
  wires = []
  visible.forEach((n, i) => {
    const source = new Set(n.inputs.map((x) => producers.get(x)).filter((x) => x != null))
    levels[i] = Math.max(0, ...[...source].map((j) => levels[j] + 1))
    for (const j of source) wires.push([j, i])
    for (const x of n.outputs) producers.set(x, i)
  })
  if (!scope || scope === executionScope) {
    const last = Math.max(...levels)
    visible.forEach((n, i) => {
      if (n.endpoint) levels[i] = last
    })
  }
  positions = arrangeGraph(
    visible,
    wires,
    levels,
    $('view').clientWidth / Math.max(1, $('view').clientHeight)
  )
  const xs = positions.map((p) => p[0]),
    ys = positions.map((p) => p[1])
  const span = Math.max(...xs) - Math.min(...xs)
  const gap = !scope && span <= 5 ? Math.min(300, 1050 / Math.max(1, span)) : 184
  gapForEdges = gap * 1.18
  positions = positions.map(([x, y]) => [
    (x - (Math.max(...xs) + Math.min(...xs)) / 2) * gap,
    (y - (Math.max(...ys) + Math.min(...ys)) / 2) * 224,
  ])
  $('labels').innerHTML = ''
  visible.forEach((n, i) => {
    let el = document.createElement('div')
    el.className = 'node'
    el.dataset.i = i
    el.title = n.name
    $('labels').append(el)
  })
}
function clearGeometry() {
  if (!renderer) return
  world.traverse((o) => {
    if (o.geometry) o.geometry.dispose()
    if (o.material) o.material.dispose()
    if (o.isInstancedMesh) o.dispose()
  })
  world.clear()
}
function geometry() {
  if (!renderer) return
  clearGeometry()
  metricColors = null
  if (inspectorTab === 'performance' && metric !== 'ms') {
    const values = visible.map((n) => report.stats(n.members || [n])[metric])
    const max = Math.max(1, ...values)
    metricColors = values.map((x) =>
      x ? 'hsl(' + Math.round(240 - 215 * Math.sqrt(x / max)) + ',72%,55%)' : '#c5cede'
    )
  }
  const selected = visible[index]
  const parents = new Set(wires.filter((e) => e[1] === index).map((e) => e[0]))
  plane = []
  visible.forEach((n, i) => {
    const [x, y] = positions[i],
      color = metricColors?.[i] || colors[n.color ?? colorOf(n)],
      active = i === index
    const matColor = new THREE.Color(color).lerp(new THREE.Color('white'), active ? 0.07 : 0.28)
    const layers =
      n.stacked && !flat
        ? n.stacked
        : n.layers?.length && !flat
          ? n.layers
          : [active ? { outputs: [n.outputs[output]] } : n]
    const depth = layers.length,
      spacing = depth > 5 ? 21 : depth > 3 ? 27 : 36
    for (const [j, layer] of layers.entries()) {
      const key = layer.outputs[0],
        data = tensor(key)
      const units = data?.shape.at(-1) ?? layer.shapes?.[0]?.at(-1)
      const height = flat
        ? 82
        : n.stacked
          ? 98
          : n.layers?.length && Number.isFinite(units)
            ? Math.min(105, 28 + 6.7 * Math.log2(1 + units))
            : n.op === 'Input' || n.endpoint
              ? 64
              : 78
      const solid = new THREE.Group()
      solid.rotation.y = flat ? 0 : -Math.PI / 2
      solid.position.set(x + (j - (depth - 1) / 2) * spacing, -y, 0)
      world.add(solid)
      const selectedLayer = active && n.outputs[output] === key
      const geo = new THREE.BoxGeometry(flat ? 76 : 61, height, depth === 1 ? 12 : 7)
      const mat = new THREE.MeshPhongMaterial({
        color: matColor,
        transparent: true,
        opacity: n.inactive ? 0.14 : active ? 0.8 : running && !parents.has(i) ? 0.21 : 0.68,
        shininess: 60,
      })
      const obj = new THREE.Mesh(geo, mat)
      solid.add(obj)
      obj.add(
        new THREE.LineSegments(
          new THREE.EdgesGeometry(geo),
          new THREE.LineBasicMaterial({
            color: selectedLayer ? '#4224b4' : color,
            transparent: true,
            opacity: 0.8,
          })
        )
      )
      if (metricColors || !data?.values.length) continue
      const count = Math.min(100, data.values.length),
        cols = Math.ceil(Math.sqrt(count)),
        rows = Math.ceil(count / cols)
      const inst = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial(),
        count
      )
      const matrix = new THREE.Matrix4(),
        width = flat ? 70 : 56,
        H = height - 5
      for (let k = 0; k < count; k++) {
        const v = data.values[Math.round(((data.values.length - 1) * k) / Math.max(1, count - 1))]
        matrix.makeScale((width / cols) * 0.89, (H / rows) * 0.89, 1)
        matrix.setPosition(
          -width / 2 + (((k % cols) + 0.5) * width) / cols,
          H / 2 - ((Math.floor(k / cols) + 0.5) * H) / rows,
          depth === 1 ? 6.6 : 4.1
        )
        inst.setMatrixAt(k, matrix)
        inst.setColorAt(
          k,
          new THREE.Color(colorValue(data, v)).lerp(
            matColor,
            selectedLayer ? 0.05 : active ? 0.25 : running ? 0.72 : 0.43
          )
        )
      }
      solid.add(inst)
      if (active) plane.push({ inst, count })
    }
  })
}
function project() {
  if (!visible.length || tensorMode) return
  const w = $('view').clientWidth,
    h = $('view').clientHeight
  const a = flat ? 0 : yaw,
    b = flat ? 0 : pitch
  factor =
    Math.min(
      1.55,
      (w - 36) / (Math.max(...positions.map((p) => Math.abs(p[0]))) * 2 + 190),
      (h - 140) / (Math.max(...positions.map((p) => Math.abs(p[1]))) * 2 + 252)
    ) * zoom
  if (renderer) {
    camera.left = -w / 2
    camera.right = w / 2
    camera.top = h / 2
    camera.bottom = -h / 2
    camera.updateProjectionMatrix()
    world.rotation.set(-b, a, 0, 'XYZ')
    world.scale.setScalar(factor)
    world.position.set(panX, (isGuide() && visible.length > 7 ? -4 : 22) - panY, 0)
  }
  const pts = positions.map(([x, y]) => [
    w / 2 + panX + x * factor * Math.cos(a),
    h / 2 -
      (isGuide() && visible.length > 7 ? -4 : 22) +
      panY +
      (y * Math.cos(b) + x * Math.sin(a) * Math.sin(b)) * factor,
  ])
  const font = Math.max(10, Math.min(19, factor * 15))
  visible.forEach((n, i) => {
    const el = $('labels').children[i],
      active = i === index,
      t = tensor(n.outputs[active ? output : 0])
    const cost =
      metricColors && !n.endpoint ? metricText(metric, report.stats(n.members || [n])[metric]) : null
    const desc =
      cost && !n.stageData
        ? cost
        : n.subtitle ||
          (n.layers?.length
            ? n.layers.length +
              (n.taps ? ' Blocks' : ' Linear') +
              (n.taps && tensor(n.outputs[0]) ? ' · ' + tensor(n.outputs[0]).values[0] : '')
            : t?.count === 1
              ? '= ' + fmt(t.values[0])
              : n.members?.length > 1
                ? n.members.length + ' 算子'
                : shape(t?.shape || n.shapes?.[0] || n.members?.[0].shapes?.[0]))
    el.classList.toggle('current', active)
    el.innerHTML = '<span>' + html(nameOf(n)) + '</span><small>' + html(desc) + '</small>'
    if (cost && n.stageData) {
      const extra = document.createElement('small')
      extra.className = 'guideCost'
      extra.textContent = cost + (metric === 'macs' ? ' MACs' : '')
      el.append(extra)
    }
    Object.assign(el.style, {
      width: 154 * factor + 'px',
      height: 134 * factor + font * 2.45 + 'px',
      left: pts[i][0] + 'px',
      top: pts[i][1] + font * 1.23 + 'px',
      fontSize: font + 'px',
      color: active ? '#6346d5' : '#283652',
      opacity: n.inactive
        ? 0.48
        : running && !active && !wires.some(([j, k]) => k === index && j === i)
          ? 0.54
          : 1,
    })
    if (edges) {
      portButtons(i, el, true)
      const k = (scope?.members || groups).indexOf(n)
      const fanIn = edges.incoming[k].size,
        fanOut = edges.outgoing[k].size
      if (fanIn > 1 || fanOut > 1) {
        const badge = document.createElement('b')
        badge.className = 'fan'
        badge.textContent = [fanIn > 1 ? '汇 ' + fanIn : '', fanOut > 1 ? '分 ' + fanOut : '']
          .filter(Boolean)
          .join(' · ')
        el.append(badge)
      }
    }
    if (!renderer)
      el.style.background =
        'linear-gradient(transparent 5%, ' + colors[n.color ?? colorOf(n)] + '44 6% 64%,transparent 65%)'
  })
  let paths = ''
  wires.forEach(([i, j], k) => {
    const [x, y] = pts[i],
      [X, Y] = pts[j]
    const active = j === index
    const far = Math.abs(X - x) > factor * gapForEdges
    if (!fullLinks && wires.length > 18 && j - i > 3 && !active && i !== index) return
    let d = 'M' + x + ' ' + y
    if (Math.abs(X - x) < factor * 30 && Math.abs(Y - y) > factor * 130) {
      const off = (x > w / 2 ? 1 : -1) * 90 * factor
      d += ' C' + (x + off) + ' ' + y + ' ' + (X + off) + ' ' + Y + ' ' + X + ' ' + Y
    } else if (far) {
      const rail = isGuide()
        ? Math.max(75, Math.min(...pts.map((p) => p[1])) - (80 + 10 * (k % 3)) * factor)
        : Math.min(y, Y) - (76 + 10 * (k % 3)) * factor
      d +=
        ' C' +
        x +
        ' ' +
        rail +
        ' ' +
        x +
        ' ' +
        rail +
        ' ' +
        (x + Math.sign(X - x) * 70 * factor) +
        ' ' +
        rail +
        ' L' +
        (X - Math.sign(X - x) * 70 * factor) +
        ' ' +
        rail +
        ' Q' +
        X +
        ' ' +
        rail +
        ' ' +
        X +
        ' ' +
        Y
    } else d += ' C' + (x + X) / 2 + ' ' + y + ' ' + (x + X) / 2 + ' ' + Y + ' ' + X + ' ' + Y
    const branch =
      edges &&
      (edges.outgoing[(scope?.members || groups).indexOf(visible[i])].size > 1 ||
        edges.incoming[(scope?.members || groups).indexOf(visible[j])].size > 1)
    const skip = branch && j - i > 1
    const color = active ? '#7354e3' : skip ? '#9875d7' : '#b4c4dc'
    paths +=
      '<path ' +
      (skip ? 'stroke-dasharray="6 4" ' : '') +
      'd="' +
      d +
      '" fill="none" stroke="' +
      color +
      '" stroke-width="' +
      (active ? 2.7 : 1.5) +
      '" opacity="' +
      (active ? 1 : running ? 0.36 : 0.84) +
      '"/><path fill="' +
      color +
      '" class="arrow" d="M-5 -4L4 0L-5 4Z"/>'
    if (active) paths += '<circle class="signal" r="6" stroke="white" stroke-width="2" fill="#6445d7"/>'
  })
  $('lines').innerHTML = paths
  for (const arrow of $('lines').querySelectorAll('.arrow')) {
    const p = arrow.previousElementSibling,
      s = p.getTotalLength() * 0.52,
      A = p.getPointAtLength(s),
      B = p.getPointAtLength(s + 1)
    arrow.setAttribute(
      'transform',
      'translate(' + A.x + ',' + A.y + ') rotate(' + (Math.atan2(B.y - A.y, B.x - A.x) * 180) / Math.PI + ')'
    )
  }
  $('scale').textContent = Math.round(zoom * 100) + '%'
  animate()
}
function animate() {
  if (tensorMode) {
    if (running) tensorView.progress(phase)
    return
  }
  for (const dot of $('lines').querySelectorAll('.signal')) {
    const p = dot.previousElementSibling.previousElementSibling,
      v = p.getPointAtLength(p.getTotalLength() * Math.min(1, phase * 1.8))
    dot.setAttribute('cx', v.x)
    dot.setAttribute('cy', v.y)
    dot.style.display = phase > 0.55 ? 'none' : ''
  }
  if (plane.length) {
    plane.forEach(({ inst, count }, j) => {
      inst.count = Math.floor(count * Math.max(0, Math.min(1, ((phase - 0.27) / 0.64) * plane.length - j)))
    })
  }
  if (renderer) renderer.render(scene, camera)
}
function render() {
  if (tensorMode) {
    mountTensor()
    return
  }
  geometry()
  project()
}
new ResizeObserver(() => {
  renderer?.setSize($('view').clientWidth, $('view').clientHeight, false)
  project()
}).observe($('view'))
let drag
$('view').onpointerdown = (e) => {
  drag = [e.clientX, e.clientY, yaw, pitch, panX, panY, e.target.closest('.node')?.dataset.i]
  $('view').setPointerCapture(e.pointerId)
}
$('view').onpointermove = (e) => {
  if (!drag) return
  const [x, y, a, b, X, Y] = drag,
    dx = e.clientX - x,
    dy = e.clientY - y
  if (Math.hypot(dx, dy) < 4) return
  drag[6] = null
  if (flat || e.shiftKey) {
    panX = X + dx
    panY = Y + dy
  } else {
    yaw = Math.min(1.04, Math.max(0.11, a + dx * 0.005))
    pitch = Math.max(-0.5, Math.min(0.5, b + dy * 0.005))
  }
  project()
}
let clicked,
  stamp = 0
$('view').onpointerup = () => {
  if (drag?.[6] != null) {
    stop()
    const i = +drag[6],
      n = visible[i],
      now = performance.now()
    if (
      n === clicked &&
      now - stamp < 450 &&
      (n.expandable || n.members?.length > 1 || n.endpoint || n.op === 'Boundary')
    )
      openNode(n)
    else select(i)
    clicked = n
    stamp = now
  }
  drag = null
}
$('view').onpointercancel = () => (drag = null)
function magnify(f) {
  zoom = Math.max(0.5, Math.min(4, zoom * f))
  project()
}
$('view').onwheel = (e) => {
  e.preventDefault()
  magnify(e.deltaY > 0 ? 0.88 : 1.14)
}
$('plus').onclick = () => magnify(1.2)
$('minus').onclick = () => magnify(1 / 1.2)
$('reset').onclick = () => {
  zoom = 1
  yaw = 0.44
  pitch = 0.27
  panX = panY = 0
  if (renderer) {
    flat = false
    $('flat').textContent = '正视图'
  }
  render()
}
$('flat').onclick = () => {
  flat = !flat
  $('flat').textContent = flat ? '3D 侧视' : '正视图'
  render()
}
$('home').onclick = goUp
$('prevPg').onclick = () => show(scope, page - 1, scope ? 0 : (page - 1) * pageSize)
$('nextPg').onclick = () => show(scope, page + 1, scope ? 0 : (page + 1) * pageSize)
$('search').oninput = (e) => {
  const q = e.target.value.toLowerCase().trim()
  $('matches').innerHTML = ''
  if (!q) return
  for (const n of all
    .filter((n) => [n.name, n.op, ...n.outputs].some((s) => s.toLowerCase().includes(q)))
    .slice(0, 12)) {
    const b = document.createElement('button')
    b.textContent = n.name
    b.onclick = () => {
      jump(n)
      $('matches').innerHTML = ''
      $('search').value = ''
    }
    $('matches').append(b)
  }
}
function tick(now) {
  if (!running) return
  phase = Math.min(
    1,
    phase + ((now - last) * parseFloat($('rate').value)) / (isGuide() && !tensorMode ? 5400 : 1450)
  )
  last = now
  animate()
  if (phase >= 1) {
    if (+$('time').value >= +$('time').max) {
      stop()
      if (!tensorMode) render()
      return
    }
    seek(+$('time').value + 1, true)
  }
  raf = requestAnimationFrame(tick)
}
$('play').onclick = () => {
  if (!model) return
  if (!result && !isGuide()) {
    $('settings').click()
    return
  }
  if (running) {
    stop()
    return
  }
  running = true
  paintTransport()
  last = performance.now()
  if (phase === 1) seek(+$('time').value === +$('time').max ? 0 : +$('time').value, true)
  raf = requestAnimationFrame(tick)
}
$('before').onclick = () => {
  stop()
  if (model) seek(+$('time').value - 1)
}
$('after').onclick = () => {
  stop()
  if (model) seek(+$('time').value + 1)
}
$('time').oninput = (e) => {
  stop()
  if (model) seek(+e.target.value)
}
document.onkeydown = (e) => {
  if (
    document.body.classList.contains('busy') ||
    e.composedPath().includes($('tensorStage')) ||
    $('config').open ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)
  )
    return
  const id = { ' ': 'play', ArrowLeft: 'before', ArrowRight: 'after' }[e.key]
  if (id) {
    e.preventDefault()
    $(id).click()
  }
}

$('links').onclick = () => {
  fullLinks = !fullLinks
  $('links').textContent = fullLinks ? '精简连线' : '全部连线'
  project()
}
