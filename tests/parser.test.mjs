import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseModel, encodeModel } from '../src/parser.js'

const sample = readFileSync(new URL('./anonymous.onnx', import.meta.url))
const fixture = () => parseModel(sample)
const tensor = (name, dims) => ({ name, type: { tensorType: { elemType: 1, shape: { dim: dims } } } })

test('anonymous graph has shape, weight and dependency metadata without ORT', () => {
  const { model, proto } = fixture()
  assert.equal(model.weights, 960)
  assert.deepEqual(model.nodes[0].weightShape, [8, 3, 3, 3])
  assert.deepEqual(model.nodes.find((n) => n.op === 'Concat').shapes, [[1, 12, 16, 16]])
  assert.deepEqual(model.nodes.find((n) => n.op === 'MaxPool').shapes, [[1, 8, 8, 8]])
  assert.deepEqual(model.nodes.at(-1).shapes, [[1, 5]])
  assert.equal(Buffer.compare(sample, encodeModel(proto)), 0)
  const tapped = { ...proto, graph: { ...proto.graph, output: [...proto.graph.output, { name: 't1' }] } }
  assert.deepEqual(parseModel(encodeModel(tapped)).model.outputs, [...model.outputs, 't1'])
  assert.equal(proto.graph.output.length, 1)
})

test('preserve zero, unknown and named axes, FP16 constants and high opsets', () => {
  const x = tensor('x', [{ dimValue: 0 }, {}, { dimParam: 'frames' }])
  const bytecode = encodeModel({
    irVersion: 10,
    opsetImport: [{ domain: '', version: 26 }],
    graph: {
      name: 'test',
      input: [x],
      output: [{ name: 'out' }],
      initializer: [{ name: '__proto__', dataType: 10, dims: [], rawData: new Uint8Array([0, 56]) }],
      node: [{ opType: 'Mul', input: ['x', '__proto__'], output: ['out'] }],
    },
  })
  const { model, proto } = parseModel(bytecode)
  assert.deepEqual(model.inputs[0].shape, [0, null, 'frames'])
  assert.equal(model.scalars.__proto__, 0.5)
  assert.deepEqual(model.nodes[0].inputs, ['x'])
  assert.deepEqual(model.nodes[0].shapes, [[0, null, 'frames']])
  assert.equal(Number(proto.opsetImport[0].version), 26)
})

test('reject invalid protobuf and external tensors, including subgraphs and functions', () => {
  assert.throws(() => parseModel(new Uint8Array([255, 255])))
  const external = {
    name: 'ref',
    dataType: 1,
    dims: [1],
    externalData: [{ key: 'location', value: 'ref.bin' }],
  }
  const constant = {
    opType: 'Constant',
    attribute: [{ name: 'value', type: 4, t: external }],
    output: ['out'],
  }
  for (const edit of [
    (p) => (p.graph.initializer[0].dataLocation = 1),
    (p) =>
      p.graph.node.push({
        opType: 'If',
        attribute: [{ name: 'then_branch', type: 5, g: { node: [constant] } }],
      }),
    (p) => p.functions.push({ name: 'test', node: [constant] }),
  ]) {
    const { proto } = fixture()
    edit(proto)
    assert.throws(() => parseModel(encodeModel(proto)), /内嵌权重/)
  }
})

test('unrecognized wire fields survive appending output taps', () => {
  const payload = Buffer.concat([sample, Buffer.from([0xa0, 0x06, 0x2a])])
  const { proto } = parseModel(payload)
  const tapped = { ...proto, graph: { ...proto.graph, output: [...proto.graph.output, { name: 't2' }] } }
  assert.deepEqual(Array.from(encodeModel(tapped).slice(-3)), [0xa0, 0x06, 0x2a])
})
