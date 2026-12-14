// Numeric NumPy archives only. Never evaluate Python literals or load pickled objects.
import { unzipSync } from 'fflate'

const LIMIT = 64 * 1024 ** 2
const kinds = {
  b1: ['bool', Uint8Array, 'getUint8'],
  i1: ['int8', Int8Array, 'getInt8'],
  u1: ['uint8', Uint8Array, 'getUint8'],
  i2: ['int16', Int16Array, 'getInt16'],
  u2: ['uint16', Uint16Array, 'getUint16'],
  i4: ['int32', Int32Array, 'getInt32'],
  u4: ['uint32', Uint32Array, 'getUint32'],
  i8: ['int64', BigInt64Array, 'getBigInt64'],
  u8: ['uint64', BigUint64Array, 'getBigUint64'],
  f2: ['float16', Uint16Array, 'getUint16'],
  f4: ['float32', Float32Array, 'getFloat32'],
  f8: ['float64', Float64Array, 'getFloat64'],
}
const types = new Map(Object.values(kinds).map(([name, ctor]) => [name, ctor]))

export function decodeHalf(bits) {
  const sign = bits & 32768 ? -1 : 1
  const exp = (bits >> 10) & 31,
    fraction = bits & 1023
  if (exp === 31) return fraction ? NaN : sign * Infinity
  return sign * (exp ? (1024 + fraction) * 2 ** (exp - 25) : fraction * 2 ** -24)
}

export function encodeHalf(x) {
  const sign = x < 0 || Object.is(x, -0) ? 32768 : 0
  x = Math.abs(x)
  if (x >= 65520) throw new Error('数值超出 float16 范围')
  const exponent = Math.max(-14, Math.floor(Math.log2(x)))
  const mantissa = x * 2 ** (10 - exponent)
  // IEEE round to nearest, ties to even.
  const floor = Math.floor(mantissa)
  const rounded = mantissa - floor === 0.5 ? floor + (floor & 1) : Math.round(mantissa)
  return sign + (exponent + 14) * 1024 + rounded
}

function header(view) {
  if (view.byteLength < 10 || view.getUint32(0) !== 0x934e554d || view.getUint16(4) !== 0x5059)
    throw new Error('NPY 文件头无效')
  const version = view.getUint8(6)
  if (![1, 2, 3].includes(version) || view.getUint8(7) !== 0) throw new Error('不支持此 NPY 版本')
  const start = version === 1 ? 10 : 12
  const length = version === 1 ? view.getUint16(8, true) : view.getUint32(8, true)
  if (length > 16384 || start + length > view.byteLength) throw new Error('NPY 文件头过大或不完整')
  const text = new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + start, length)).trim()
  const fields = new Map()
  const token =
    /\s*['"](descr|fortran_order|shape)['"]\s*:\s*('[^']*'|"[^"]*"|True|False|\([\d, ]*\))\s*(,|})\s*/y
  let i = 1
  if (text[0] !== '{' || !text.endsWith('}')) throw new Error('NPY 元数据无效')
  while (i < text.length - 1) {
    token.lastIndex = i
    const match = token.exec(text)
    if (!match || fields.has(match[1])) throw new Error('仅支持数值型 NPY 数组')
    fields.set(match[1], match[2])
    i = token.lastIndex
    if (match[3] === '}' && i !== text.length) throw new Error('NPY 字段格式错误')
  }
  const order = fields.get('fortran_order'),
    tuple = fields.get('shape')
  const descriptor = /^['"]([|<>=])([fiub][1248])['"]$/.exec(fields.get('descr'))
  if (!descriptor || !Object.hasOwn(kinds, descriptor[2]))
    throw new Error('仅支持数值或布尔数组，禁止 object / pickle')
  if (!['True', 'False'].includes(order) || !tuple?.startsWith('(')) throw new Error('NPY 形状或顺序无效')
  const raw = tuple.slice(1, -1).trim().replace(/,$/, '')
  const axes = raw ? raw.split(',').map((x) => x.trim()) : []
  if (axes.length > 64 || axes.some((x) => !/^\d+$/.test(x) || Number(x) > LIMIT))
    throw new Error('NPY 维度无效')
  return {
    shape: axes.map(Number),
    fortran: order === 'True',
    little: descriptor[1] !== '>',
    kind: kinds[descriptor[2]],
    offset: start + length,
  }
}

function decode(bytes, input, remaining, symbols) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const {
    shape,
    fortran,
    little,
    kind: [srcType, src, getter],
    offset,
  } = header(view)
  const dtype = input.dtype,
    Target = types.get(dtype)
  if (!Target) throw new Error('不支持输入类型 ' + dtype)
  if (input.shape && input.shape.length !== shape.length) throw new Error('输入维数不匹配')
  const strides = []
  let count = 1
  for (const [axis, size] of shape.entries()) {
    let expected = input.shape?.[axis]
    if (typeof expected === 'string') {
      if (!symbols.has(expected)) symbols.set(expected, size)
      expected = symbols.get(expected)
    }
    if (expected != null && size !== expected) throw new Error('输入形状不匹配')
    strides.push(count)
    count *= size
    if (!Number.isSafeInteger(count)) throw new Error('数组维度过大')
  }
  const width = src.BYTES_PER_ELEMENT
  if (count * width !== view.byteLength - offset) throw new Error('数组长度与形状不匹配')
  if (count * Target.BYTES_PER_ELEMENT > remaining) throw new Error('NPZ 转换后超过 64 MiB')
  const data = new Target(count)
  const bigint = dtype === 'int64' || dtype === 'uint64'
  for (let j = 0; j < count; j++) {
    let idx = j
    if (fortran && shape.length > 1) {
      idx = 0
      let flat = j
      for (let d = shape.length - 1; d >= 0; d--) {
        idx += (flat % shape[d]) * strides[d]
        flat = Math.floor(flat / shape[d])
      }
    }
    let value = view[getter](offset + idx * width, little)
    if (srcType === 'float16') value = decodeHalf(value)
    if (srcType === 'bool') value = +!!value
    if (typeof value !== 'bigint' && !Number.isFinite(value)) throw new Error('含非有限数值')
    if (bigint) data[j] = typeof value === 'bigint' ? value : BigInt(Math.trunc(value))
    else if (dtype === 'bool') data[j] = +!!value
    else if (dtype === 'float16') data[j] = encodeHalf(Number(value))
    else {
      data[j] = Number(value)
      if (!Number.isFinite(data[j])) throw new Error('转换后含非有限数值')
    }
  }
  return { dtype, shape, data }
}

export async function readNpz(file, inputs) {
  const arrays = new Map()
  if (!file) return arrays
  if ((file.size ?? file.byteLength) > LIMIT + 1024 ** 2) throw new Error('NPZ 文件超过 65 MiB')
  const bytes =
    file instanceof Blob
      ? new Uint8Array(await file.arrayBuffer())
      : new Uint8Array(file.buffer || file, file.byteOffset || 0, file.byteLength)
  const models = new Map(inputs.map((x) => [x.name, x]))
  const names = new Map(),
    symbols = new Map()
  let expanded = 0,
    remaining = LIMIT
  // fflate calls the filter before allocating the output buffer for each member.
  let archive
  try {
    archive = unzipSync(bytes, {
      filter({ name, originalSize, compression, size }) {
        const key = name.slice(0, -4)
        if (!name.endsWith('.npy') || !models.has(key) || names.has(key))
          throw new Error('NPZ 输入名无效或重复：' + name.slice(0, 160))
        if (
          !Number.isSafeInteger(originalSize) ||
          originalSize < 10 ||
          (!compression && size !== originalSize)
        )
          throw new Error('NPZ 文件长度无效')
        expanded += originalSize
        if (expanded > LIMIT) throw new Error('NPZ 解压后超过 64 MiB')
        names.set(key, originalSize)
        return true
      },
    })
  } catch (e) {
    throw new Error('无法读取 NPZ：' + e.message)
  }
  if (!names.size) throw new Error('NPZ 没有输入数组')
  for (const [name, size] of names) {
    const raw = archive[name + '.npy']
    if (raw?.length !== size) throw new Error('NPZ 数组不完整')
    let result
    try {
      result = decode(raw, models.get(name), remaining, symbols)
    } catch (e) {
      throw new Error(name + '：' + e.message)
    }
    remaining -= result.data.byteLength
    arrays.set(name, result)
  }
  return arrays
}
