import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseModel } from '../src/parser.js'
import { recognize } from '../src/recognize.js'
import { analyzeNetwork } from '../src/analysis.js'
import { readNetwork, spatialSpans } from '../src/reader.js'
import { topology } from '../src/topology.js'

test('anonymous fan-out, join, residual, exact output and receptive field', () => {
  const { model } = parseModel(new Uint8Array(readFileSync(new URL('anonymous.onnx', import.meta.url))))
  const findings = recognize(model)
  const report = analyzeNetwork(model, null, findings)
  const { stages } = readNetwork(model, report)
  for (const op of ['Concat', 'Add']) {
    const stage = stages.find((s) => s.nodes.some((n) => n.op === op))
    assert.equal(stage.from.length, 2)
  }
  assert.equal(report.byType.get('Residual').length, 1)
  assert.deepEqual(
    stages.flatMap((s) => s.nodes),
    model.nodes
  )
  assert.deepEqual(spatialSpans(model, report).get('t9').span, [6, 6])
  const graph = topology(model, model.nodes, findings)
  const exec = graph.execute(true)
  assert.deepEqual(exec.at(-1).outputs, model.outputs)
  assert.deepEqual([...graph.adjacency(exec).incoming.at(-1)], [exec.length - 2])
})
