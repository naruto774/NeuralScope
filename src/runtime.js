// Model bytes and the current activation snapshot stay in this tab only.
// Each imported model gets its own worker so it can release the entire WASM heap.
export function createRuntime({model, proto, bytes}, encodeModel) {
  let worker, closed = false, seq = 0
  const pending = new Map()

  function dispose(reason = new Error('模型已切换，请重新运行推理')) {
    closed = true
    worker?.terminate()
    worker = undefined
    for (const {reject} of pending.values()) reject(reason)
    pending.clear()
  }

  function request(payload, transfers = []) {
    if (closed) throw new Error('模型会话已关闭')
    if (!worker) {
      worker = new Worker(new URL('./runtime-worker.js', import.meta.url), {type:'module'})
      worker.onmessage = ({data}) => {
        const job = pending.get(data.seq)
        if (!job) return
        pending.delete(data.seq)
        if (data.error) job.reject(new Error(data.error))
        else job.resolve(data.result)
      }
      worker.onerror = e => dispose(new Error(e.message || '浏览器无法加载推理工作线程'))
      worker.onmessageerror = () => dispose(new Error('无法读取浏览器推理结果'))
    }
    return new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, {resolve,reject})
      try { worker.postMessage({...payload,seq:id}, transfers) }
      catch (error) { pending.delete(id); reject(error) }
    })
  }

  // Run the probe with extra graph outputs. Benchmark the original graph unchanged.
  function infer(method, form) {
    if (form.get('id') !== model.id) throw new Error('模型已切换，请重新配置输入')
    const spec = JSON.parse(form.get('inputs') || '{}')
    const file = form.get('file')
    const names = new Set(model.outputs)
    const extra = []
    if (method === 'run') {
      for (const node of model.nodes) for (const name of node.outputs) {
        if (!names.has(name)) { names.add(name); extra.push({name}) }
      }
    }
    const graph = proto.graph
    const buffer = extra.length
      ? encodeModel({...proto,graph:{...graph,output:[...graph.output,...extra]}})
      : bytes ? bytes.slice() : encodeModel(proto)
    return request({method,buffer,inputs:model.inputs,spec,file},[buffer.buffer])
  }

  return {
    run: form => infer('run',form),
    profile: form => infer('profile',form),
    plane(args) {
      const options = args instanceof FormData ? Object.fromEntries(args) : args
      if (options.id !== model.id) throw new Error('模型已切换，无法读取张量')
      return request({method:'plane', options})
    },
    dispose
  }
}
