// Test the built static app under a project subpath using an installed Chromium.
import { encodeModel } from '../src/parser.js'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { fileURLToPath } from 'node:url'

const server = await preview({ base: '/web/', preview: { host: '127.0.0.1', port: 0, open: false } })
const base = 'http://127.0.0.1:' + server.httpServer.address().port
let browser
try {
  browser = await chromium.launch(
    process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }
  )
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = [],
    requests = []
  p.setDefaultTimeout(15000)
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('console', (msg) => {
    if (msg.type() === 'error') console.error(msg.text().slice(0, 400))
  })
  p.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + r.url())
  })
  await p.context().route('**/*', (route) => {
    const request = route.request(),
      url = request.url()
    requests.push(url)
    if (request.method() !== 'GET' || !url.startsWith(base + '/web/') || url.includes('/api/')) {
      errors.push(request.method() + ' ' + url)
      return route.abort()
    }
    return route.continue()
  })
  await p.goto(base + '/web/')
  await p.waitForSelector('#intro:visible')
  assert.deepEqual(
    await p
      .locator('header button')
      .allTextContents()
      .then((a) => a.map((t) => t.trim())),
    ['导入 ONNX', '输入与推理']
  )
  assert.doesNotMatch(await p.locator('header').textContent(), /V\d|示例|演示/i)
  await p.setInputFiles('#file', fileURLToPath(new URL('anonymous.onnx', import.meta.url)))
  await p.waitForSelector('body:not(.busy) #config[open]')
  await p.click('#readOnly')
  await p.click('[data-view=guide]')
  assert.equal(await p.locator('#journey button').count(), 10)
  assert(!requests.some((s) => s.endsWith('.wasm')))
  await p.click('#settings')
  await p.selectOption('#fields select', 'one')
  await p.click('#run')
  await p.waitForSelector('body:not(.busy)')
  if (await p.locator('#config').isVisible()) throw Error(await p.locator('#problem').textContent())
  await p.click('[data-view=execution]')
  await p.locator('#nextPg:visible').click()
  await p.locator('.node').last().click()
  assert.equal(await p.locator('#info h2').textContent(), 't13')
  await p.waitForFunction(() => document.querySelector('#value')?.textContent.includes('0.184'))
  await p.click('[data-view=tensor]')
  await p.waitForSelector('#tensorStage svg')
  await p.click('[data-report=ms]')
  await p.waitForFunction(() => document.querySelector('[data-report=ms] b').textContent.endsWith('ms'))
  await p.click('[data-view=architecture]')
  await p.click('[data-view=operators]')
  await p.click('[data-view=guide]')
  await p.click('#play')
  await p.waitForSelector('#play.playing')
  await p.click('#play')
  // An unnamed dynamic Conv output can be encoded by WASM as an unsigned -1.
  const port = (name) => ({
    name,
    type: {
      tensorType: { elemType: 1, shape: { dim: [{ dimValue: 1 }, { dimValue: 1 }, { dimParam: 'time' }] } },
    },
  })
  const dynamic = encodeModel({
    irVersion: 9,
    opsetImport: [{ version: 18 }],
    graph: {
      name: 'dynamic',
      input: [port('x')],
      output: [port('out')],
      initializer: [{ name: 'filter', dataType: 1, dims: [1, 1, 3], floatData: [1, 1, 1] }],
      node: [
        {
          opType: 'Conv',
          input: ['x', 'filter'],
          output: ['hidden'],
          attribute: [{ name: 'pads', type: 7, ints: [1, 1] }],
        },
        { opType: 'Relu', input: ['hidden'], output: ['out'] },
      ],
    },
  })
  await p.setInputFiles('#file', {
    name: 'dynamic.onnx',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(dynamic),
  })
  await p.waitForSelector('body:not(.busy) #config[open]')
  await p.fill('[data-symbol=time]', '64')
  await p.selectOption('#fields select', 'one')
  await p.click('#run')
  await p.waitForSelector('body:not(.busy)')
  if (await p.locator('#config').isVisible()) throw Error(await p.locator('#problem').textContent())
  await p.click('[data-view=execution]')
  await p.locator('#labels .node').nth(1).click()
  await p.waitForFunction(() => document.querySelector('#value')?.textContent.trim().endsWith(' 2'))
  assert.match(await p.locator('#info').textContent(), /1 × 1 × 64/)
  assert.deepEqual(errors, [])
  console.log(
    'Browser smoke test passed. Requests:',
    requests.map((s) => s.slice(base.length))
  )
} finally {
  await browser?.close()
  await server.close()
}
