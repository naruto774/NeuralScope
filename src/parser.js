// All structure reading happens in memory. No ONNX Runtime session is created here.
import protobuf from 'protobufjs/light.js'
import schema from './onnx-schema.js'

const root = protobuf.Root.fromJSON(schema)
const Model = root.lookupType('onnx.ModelProto')
const Tensor = root.lookupType('onnx.TensorProto')
const decoder = new TextDecoder()
const names = [
  '',
  'float32',
  'uint8',
  'int8',
  'uint16',
  'int16',
  'int32',
  'int64',
  'string',
  'bool',
  'float16',
  'float64',
  'uint32',
  'uint64',
  'complex64',
  'complex128',
  'bfloat16',
  'float8e4m3fn',
  'float8e4m3fnuz',
  'float8e5m2',
  'float8e5m2fnuz',
  'uint4',
  'int4',
  'float4e2m1',
  'float8e8m0',
  'uint2',
  'int2',
  'float6e2m3',
  'float6e3m2',
]
const bits = [
  0, 32, 8, 8, 16, 16, 32, 64, 0, 8, 16, 64, 32, 64, 64, 128, 16, 8, 8, 8, 8, 4, 4, 4, 8, 2, 2, 6, 6,
]
const product = (dims) => dims.reduce((n, d) => n * d, 1)

// protobufjs 8 retains unknown wire fields. Keep them enumerable on both
// objects copied by the output-tap code so spreading them cannot drop data.
export function encodeModel(proto) {
  return Model.encode(proto).finish()
}

function checkEmbedded(msg) {
  if (msg.$type === Tensor) {
    if (msg.externalData.length || msg.dataLocation === 1) {
      throw Error('仅支持内嵌权重的 ONNX，请先合并外部数据。')
    }
    return
  }
  for (const field of msg.$type.fieldsArray) {
    if (!field.resolvedType?.fields || !Object.hasOwn(msg, field.name)) continue
    const value = msg[field.name]
    if (field.repeated) for (const item of value) checkEmbedded(item)
    else if (value) checkEmbedded(value)
  }
}
function shape(value) {
  return (
    value.type?.tensorType?.shape?.dim.map((d) =>
      Object.hasOwn(d, 'dimValue') ? Number(d.dimValue) : d.dimParam || null
    ) ?? null
  )
}
function describe(t) {
  const type = t.type?.tensorType
  if (!type) throw Error('当前版本仅支持张量输入')
  return { name: t.name, shape: shape(t), dtype: names[type.elemType] || 'unknown' }
}
function storage(t, count) {
  if (t.dataType === 8) return t.stringData.reduce((n, s) => n + s.byteLength, 0)
  return Math.ceil((count * (bits[t.dataType] || 0)) / 8)
}
function half(value) {
  const exponent = (value >> 10) & 31,
    fraction = value & 1023
  if (exponent === 31) return NaN
  return (
    (value & 32768 ? -1 : 1) * (exponent ? (1 + fraction / 1024) * 2 ** (exponent - 15) : fraction * 2 ** -24)
  )
}
// Read only small numeric constants needed by shape and pattern analysis.
// Typed views avoid copying large raw weight buffers.
function smallValues(t) {
  const length = product(t.dims.map(Number))
  if (length < 1 || length > 64) return
  const code = t.dataType
  const method = [
    null,
    'Float32',
    'Uint8',
    'Int8',
    'Uint16',
    'Int16',
    'Int32',
    'BigInt64',
    null,
    null,
    'Uint16',
    'Float64',
    'Uint32',
    'BigUint64',
    null,
    null,
    'Uint16',
  ][code]
  if (!method) return
  const stride = bits[code] / 8
  const raw = t.rawData
  const view = raw.length && new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const packed =
    code === 1
      ? t.floatData
      : code === 7
        ? t.int64Data
        : code === 11
          ? t.doubleData
          : code === 12 || code === 13
            ? t.uint64Data
            : t.int32Data
  if (view ? view.byteLength !== length * stride : packed.length !== length) return
  const values = []
  for (let i = 0; i < length; i++) {
    let v = Number(view ? view['get' + method](i * stride, true) : packed[i])
    if (code === 10) v = half(v)
    if (code === 16) {
      const buf = new DataView(new ArrayBuffer(4))
      buf.setUint16(0, v)
      v = buf.getFloat32(0)
    }
    if (!Number.isFinite(v)) return
    values.push(v)
  }
  return values
}
function attrsOf(n) {
  const result = Object.create(null)
  for (const a of n.attribute) {
    if (a.type === 1 && Number.isFinite(a.f)) result[a.name] = a.f
    if (a.type === 2) result[a.name] = Number(a.i)
    if (a.type === 3 && a.s.length <= 128) result[a.name] = decoder.decode(a.s)
    if (a.type === 6 && a.floats.length <= 32 && a.floats.every(Number.isFinite))
      result[a.name] = [...a.floats]
    if (a.type === 7 && a.ints.length <= 32) result[a.name] = a.ints.map(Number)
  }
  return result
}

export function parseModel(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes)
  if (bytes.byteLength > 256 * 1024 * 1024) throw Error('模型文件超过 256 MiB')
  let proto
  const reader = protobuf.Reader.create(bytes)
  reader.discardUnknown = false
  try {
    proto = Model.decode(reader)
  } catch {
    throw Error('无法解析 ONNX 文件，请检查文件格式和完整性。')
  }
  const graph = proto.graph
  if (!graph?.output.length) throw Error('ONNX 缺少计算图或图输出。')
  if (graph.node.length > 5000) throw Error('超过 5000 个节点，请拆分模型。')
  for (const obj of [proto, graph]) {
    if (obj.$unknowns) Object.defineProperty(obj, '$unknowns', { enumerable: true })
  }
  checkEmbedded(proto)

  const initializers = Object.create(null),
    scalars = Object.create(null)
  const dims = new Map(),
    constants = new Map(),
    fixedDims = new Map()
  const save = (key, values) => {
    if (!values) return
    constants.set(key, values)
    if (values.length === 1) scalars[key] = values[0]
  }
  let weights = 0
  function weight(t, sparse) {
    const count = product(t.dims.map(Number))
    if (!Number.isSafeInteger(count) || count < 0) throw Error('无效的权重形状')
    const extra = sparse ? storage(sparse.indices, product(sparse.indices.dims.map(Number))) : 0
    initializers[t.name] = { count, bytes: storage(t, count) + extra }
    weights += count
    fixedDims.set(t.name, (sparse || t).dims.map(Number))
    dims.set(t.name, fixedDims.get(t.name))
    if (!sparse) save(t.name, smallValues(t))
  }
  for (const t of graph.initializer) weight(t)
  for (const sparse of graph.sparseInitializer) weight(sparse.values, sparse)
  const isWeight = (name) => Object.hasOwn(initializers, name)
  const inputs = graph.input.filter((t) => !isWeight(t.name)).map(describe)
  const outputs = graph.output.map((t) => t.name)
  for (const t of [...graph.input, ...graph.valueInfo, ...graph.output]) {
    const s = shape(t)
    if (s) dims.set(t.name, s)
  }
  const nodes = graph.node.map((n, i) => {
    const op = n.opType,
      allInputs = [...n.input],
      out = n.output.filter(Boolean)
    const attrs = attrsOf(n)
    if (op === 'Constant' && out.length) {
      const tensor = n.attribute.find((a) => a.name === 'value')?.t
      if (tensor) {
        fixedDims.set(out[0], tensor.dims.map(Number))
        save(out[0], smallValues(tensor))
      } else {
        const value = attrs.value_int ?? attrs.value_float ?? attrs.value_ints ?? attrs.value_floats
        if (value != null) {
          fixedDims.set(out[0], Array.isArray(value) ? [value.length] : [])
          save(out[0], [].concat(value))
        }
      }
      if (fixedDims.has(out[0])) dims.set(out[0], fixedDims.get(out[0]))
    }
    const weightNames = [...new Set(allInputs.filter(isWeight))]
    const node = {
      name: n.name || op + '_' + i,
      op,
      attrs,
      allInputs,
      weightNames,
      weightShape: fixedDims.get(allInputs[1]) ?? null,
      inputs: allInputs.filter((x) => x && !isWeight(x)),
      outputs: out,
      params: weightNames.reduce((sum, x) => sum + initializers[x].count, 0),
    }
    if (!n.domain || n.domain === 'ai.onnx') inferShapes(node, dims, constants)
    node.shapes = out.map((x) => dims.get(x) ?? null)
    return node
  })
  const model = { id: cryptoId(), inputs, outputs, nodes, scalars, initializers, weights }
  return { model, proto, bytes }
}
let nextId = 0
function cryptoId() {
  return globalThis.crypto?.randomUUID?.() ?? 'local-' + ++nextId
}

// Static, best-effort shape propagation. Declared graph dimensions always
// win, and an unknown extent stays null instead of becoming a fabricated 1.
const unary = new Set(
  (
    'Identity Abs Neg Sign Ceil Floor Round Exp Log Erf Sqrt Sin Cos Tanh Sigmoid ' +
    'Cast Clip Relu Elu LeakyRelu PRelu Gelu HardSwish HardSigmoid Mish Softplus Softmax LogSoftmax ' +
    'Dropout CumSum BatchNormalization LayerNormalization InstanceNormalization RMSNormalization'
  ).split(' ')
)
const binary = new Set(
  'Add Sub Mul Div Pow Mod Less Greater LessOrEqual GreaterOrEqual Equal And Or Xor'.split(' ')
)
const numeric = Number.isSafeInteger
const size = (dims) => (dims.every(numeric) ? product(dims) : null)
const normalizeAxis = (axis, rank) => (axis < 0 ? rank + axis : axis)
function broadcast(a, b) {
  const rank = Math.max(a.length, b.length)
  return Array.from({ length: rank }, (_, i) => {
    const lhs = i < rank - a.length ? 1 : a[i - rank + a.length]
    const rhs = i < rank - b.length ? 1 : b[i - rank + b.length]
    if (lhs === rhs || rhs === 1) return lhs
    if (lhs === 1) return rhs
    return null
  })
}
function windowShape(op, a, x, w) {
  const isConv = op === 'Conv'
  const k = a.kernel_shape || (isConv && w?.slice(2))
  if (!k || k.length !== x.length - 2 || a.ceil_mode) return
  const spatial = k.map((kernel, i) => {
    const n = x[i + 2],
      stride = a.strides?.[i] ?? 1,
      dilation = a.dilations?.[i] ?? 1
    if (a.auto_pad?.startsWith('SAME')) return stride === 1 ? n : numeric(n) ? Math.ceil(n / stride) : null
    const padding = (a.pads?.[i] ?? 0) + (a.pads?.[i + k.length] ?? 0)
    const delta = padding - dilation * (kernel - 1)
    if (!delta && stride === 1) return n
    return numeric(n) ? Math.floor((n + delta - 1) / stride) + 1 : null
  })
  return [x[0], isConv ? (w?.[0] ?? null) : x[1], ...spatial]
}
function inferShapes(node, dims, constants) {
  const { op, attrs: a, allInputs: xs, outputs: ys } = node
  const y = ys[0],
    x = dims.get(xs[0]),
    w = dims.get(xs[1])
  if (!x || !y || x.length > 64 || (w && w.length > 64)) return
  const rank = x.length,
    axis = normalizeAxis(a.axis ?? 0, rank)
  const s = xs.map((t) => constants.get(t))
  let result
  if (unary.has(op)) {
    result = x
    if (op === 'Identity' && s[0]) constants.set(y, s[0])
  } else if (binary.has(op) && w) {
    result = broadcast(x, w)
    // Shape subgraphs emitted by chunk/split often calculate bounds at run time.
    if (s[0] && s[1] && s[0].length === 1 && s[1].length === 1) {
      const u = s[0][0],
        v = s[1][0]
      const value = { Add: u + v, Sub: u - v, Mul: u * v, Div: Math.trunc(u / v) }[op]
      if (numeric(u) && numeric(v) && numeric(value)) constants.set(y, [value])
    }
  } else if (['Conv', 'MaxPool', 'AveragePool'].includes(op)) {
    result = windowShape(op, a, x, w)
  } else if (op === 'GlobalAveragePool' || op === 'GlobalMaxPool') {
    result = x.map((d, i) => (i < 2 ? d : 1))
  } else if (op === 'Transpose') {
    result = a.perm ? a.perm.map((i) => x[i] ?? null) : x.slice().reverse()
  } else if (op === 'Gemm' && w) {
    result = [x[a.transA ? 1 : 0], w[a.transB ? 0 : 1]]
  } else if (op === 'MatMul' && w) {
    result = broadcast(x.slice(0, -2), w.slice(0, -2))
    if (rank > 1) result.push(x.at(-2))
    if (w.length > 1) result.push(w.at(-1))
  } else if (op === 'Flatten') {
    const cut = normalizeAxis(a.axis ?? 1, rank)
    result = [size(x.slice(0, cut)), size(x.slice(cut))]
  } else if (op === 'Shape') {
    const values = x.slice(a.start ?? 0, a.end)
    constants.set(y, values)
    result = [values.length]
  } else if (op === 'Gather' && w) {
    result = [...x.slice(0, axis), ...w, ...x.slice(axis + 1)]
    if (rank === 1 && s[0] && s[1])
      constants.set(
        y,
        s[1].map((i) => s[0].at(i) ?? null)
      )
  } else if (op === 'Reshape' && s[1]) {
    result = s[1].map((d, i) => (d === 0 && !a.allowzero ? (x[i] ?? null) : d))
    const index = result.indexOf(-1)
    if (index !== -1) {
      const count = size(x),
        divisor = size(result.filter((_, i) => i !== index))
      result[index] = divisor && count != null && count % divisor === 0 ? count / divisor : null
    }
  } else if (op === 'Unsqueeze' || op === 'Squeeze' || op.startsWith('Reduce')) {
    const axes = a.axes ?? s[1]
    if (xs[1] && !axes) return
    if (op === 'Unsqueeze' && axes) {
      result = x.slice()
      const order = axes.map((v) => normalizeAxis(v, rank + axes.length)).sort((a, b) => a - b)
      for (const i of order) result.splice(i, 0, 1)
    } else if (op === 'Squeeze') {
      if (!axes && !x.every(numeric)) return
      result = x.filter((d, i) => (axes ? !axes.some((v) => normalizeAxis(v, rank) === i) : d !== 1))
    } else if (op.startsWith('Reduce')) {
      const reduce = axes?.length || a.noop_with_empty_axes ? (axes ?? []) : x.map((_, i) => i)
      const reduced = new Set(reduce.map((v) => normalizeAxis(v, rank)))
      result = x.flatMap((d, i) => (!reduced.has(i) ? [d] : a.keepdims === 0 ? [] : [1]))
    }
  } else if (op === 'Slice') {
    const starts = a.starts ?? s[1],
      ends = a.ends ?? s[2]
    const axes = a.axes ?? s[3] ?? starts?.map((_, i) => i)
    if (!starts || !ends || !axes || (xs[3] && !s[3]) || (xs[4] && !s[4])) return
    result = x.slice()
    for (const [i, raw] of axes.entries()) {
      const d = normalizeAxis(raw, rank),
        n = x[d],
        step = s[4]?.[i] ?? 1
      if (d < 0 || d >= rank) return
      const clamp = (v) => Math.max(0, Math.min(n, v < 0 ? n + v : v))
      result[d] =
        numeric(n) && Number.isInteger(starts[i]) && Number.isInteger(ends[i]) && step > 0
          ? Math.max(0, Math.ceil((clamp(ends[i]) - clamp(starts[i])) / step))
          : null
    }
  } else if (op === 'Concat' && axis >= 0 && axis < rank) {
    const lengths = xs.map((t) => dims.get(t)?.[axis])
    result = x.slice()
    result[axis] = lengths.every(numeric) ? lengths.reduce((a, b) => a + b, 0) : null
    if (rank === 1 && s.every(Boolean) && result[axis] <= 64) constants.set(y, s.flat())
  }
  if (result && !dims.has(y)) dims.set(y, result)
}
