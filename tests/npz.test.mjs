import assert from 'node:assert/strict'
import test from 'node:test'
import { zipSync } from 'fflate'
import { readNpz } from '../src/npz.js'

function npy(desc, dims, data, order = false, version = 1) {
  const tuple = dims.length === 1 ? dims[0] + ',' : dims.join(', ')
  const dict =
    "{'descr': '" +
    desc +
    "', 'fortran_order': " +
    (order ? 'True' : 'False') +
    ", 'shape': (" +
    tuple +
    '), }'
  const buffer = Buffer.alloc(128 + data.byteLength, 32)
  buffer.set([147, 78, 85, 77, 80, 89, version, 0])
  if (version === 1) buffer.writeUInt16LE(118, 8)
  else buffer.writeUInt32LE(116, 8)
  buffer.write(dict, version === 1 ? 10 : 12)
  buffer[127] = 10
  buffer.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 128)
  return buffer
}
const input = (name = 'x', dtype = 'float32', shape = null) => ({ name, dtype, shape })
const load = (data, inputs = [input()]) => readNpz(new Blob([zipSync(data)]), inputs)

test('NPZ accepts partial inputs, row/column layouts, big endian, scalars and Unicode names', async () => {
  const out = await load(
    {
      '矩阵.npy': npy('>i2', [2, 3], new Uint8Array([0, 1, 0, 4, 0, 2, 0, 5, 0, 3, 0, 6]), true, 2),
      'scalar.npy': npy('<f8', [], new Float64Array([1.25])),
      'bool.npy': npy('|b1', [2], new Uint8Array([1, 0])),
      'tokens.npy': npy('<i8', [1], new BigInt64Array([2n ** 60n + 3n])),
    },
    [
      input('矩阵', 'float32', ['N', 3]),
      input('scalar'),
      input('tokens', 'int64'),
      input('bool', 'bool'),
      input('other'),
    ]
  )
  assert.equal(out.size, 4)
  assert.deepEqual(out.get('矩阵'), {
    shape: [2, 3],
    dtype: 'float32',
    data: new Float32Array([1, 2, 3, 4, 5, 6]),
  })
  assert.deepEqual(out.get('scalar').shape, [])
  assert.equal(out.get('scalar').data[0], 1.25)
  assert.deepEqual([...out.get('bool').data], [1, 0])
  assert.equal(out.get('tokens').data[0], 2n ** 60n + 3n)
})

test('NPZ handles half precision and casts to the declared model dtype', async () => {
  const bits = [0, 32768, 15360, 48128, 11878, 31743, 1, 1024]
  const from = await load({ 'x.npy': npy('<f2', [8], new Uint16Array(bits)) })
  const back = await load({ 'x.npy': npy('<f4', [8], from.get('x').data) }, [input('x', 'float16')])
  assert.deepEqual([...back.get('x').data], bits)
})

test('NPZ rejects unsafe contents, invalid keys and dimensions', async () => {
  const x = npy('<f4', [1], new Float32Array([1]))
  await assert.rejects(load({ 'other.npy': x }), /输入名/)
  await assert.rejects(load({ 'x.npy': npy('|O', [1], new Uint8Array(8)) }), /object/)
  await assert.rejects(load({ 'x.npy': x.subarray(0, -1) }), /长度/)
  await assert.rejects(load({ 'x.npy': npy('<f4', [1], new Float32Array([NaN])) }), /非有限/)
  await assert.rejects(load({ 'x.npy': x }, [input('x', 'int32', [2])]), /形状/)
  await assert.rejects(
    load({ 'x.npy': x, 'y.npy': npy('<f4', [2], new Float32Array(2)) }, [
      input('x', 'float32', ['N']),
      input('y', 'float32', ['N']),
    ]),
    /形状/
  )
  await assert.rejects(readNpz({ size: 66 * 1024 ** 2 }), /65 MiB/)
  await assert.rejects(readNpz(new Uint8Array(5), [input()]), /无法读取/)
})

test('NPZ checks duplicates and decompression limits before allocating outputs', async () => {
  const x = npy('<f4', [1], new Float32Array([1]))
  const dup = Buffer.from(zipSync({ 'x.npy': x, 'y.npy': x }))
  dup[dup.lastIndexOf('y.npy')] = 'x'.charCodeAt(0)
  await assert.rejects(readNpz(dup, [input()]), /重复/)
  // Keep the claimed compression ratio plausible, with padding after the entry.
  const archive = Buffer.from(zipSync({ 'x.npy': x }))
  const big = Buffer.concat([archive.subarray(0, -22), Buffer.alloc(70000), archive.subarray(-22)])
  const d = big.lastIndexOf(Buffer.from([80, 75, 1, 2]))
  big.writeUInt32LE(70000, d + 20)
  big.writeUInt32LE(65 * 1024 ** 2, d + 24)
  await assert.rejects(readNpz(big, [input()]), /64 MiB/)
})
