import * as ort from 'onnxruntime-web/wasm'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import {readNpz, encodeHalf, decodeHalf} from './npz.js'

ort.env.wasm.wasmPaths = {wasm:new URL(wasmUrl, self.location.href).href}
ort.env.wasm.numThreads = 1
ort.env.wasm.proxy = false
ort.env.logLevel = 'error'

const types = new Map(Object.entries({
  float32:Float32Array, float64:Float64Array, float16:Uint16Array,
  int8:Int8Array, uint8:Uint8Array, int16:Int16Array, uint16:Uint16Array,
  int32:Int32Array, uint32:Uint32Array, int64:BigInt64Array, uint64:BigUint64Array, bool:Uint8Array
}))
const inputLimit = 64 * 1024 ** 2
const traceLimit = 512 * 1024 ** 2
let snapshot, runId = 0

function makeData(dtype, length, options, name, random) {
  const data = new (types.get(dtype))(length)
  const {fill='zero', data:values} = options
  if (values != null) {
    if (!Array.isArray(values) || values.length !== length) throw Error(name+' 自定义数值个数与形状不匹配')
  } else if (fill === 'zero') return data
  else if (!['one','random'].includes(fill)) throw Error(name+' 填充方式无效')
  const floating = dtype.startsWith('float')
  for (let i=0;i<length;i++) {
    const x = values ? values[i] : fill==='one' ? 1 : floating ? random() : Math.floor(random()*2)
    if (!Number.isFinite(x)) throw Error(name+' 含非有限输入')
    if (dtype==='float16') data[i] = encodeHalf(x)
    else if (dtype==='int64' || dtype==='uint64') {
      if (!Number.isSafeInteger(x) || dtype==='uint64' && x<0) throw Error(name+' 请使用安全整数或 NPZ')
      data[i] = BigInt(x)
    } else {
      data[i] = x
      if (!Number.isFinite(data[i]) || !floating && (data[i]!==x || dtype==='bool' && x!==0 && x!==1)) {
        throw Error(name+' 数值超出 '+dtype+' 表示范围')
      }
    }
  }
  return data
}

async function feedsFor({inputs, spec, file}) {
  const arrays = file ? await readNpz(file,inputs) : new Map()
  const feeds = Object.create(null), symbols = new Map()
  let size=0, seed=42
  const random=()=> (seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296
  for (const {name,dtype,shape:expected} of inputs) {
    if (!types.has(dtype)) throw Error('浏览器推理暂不支持输入类型 '+dtype)
    const np = arrays.get(name), options = Object.hasOwn(spec,name) ? spec[name] : null
    if (!np && !options) throw Error('缺少输入 '+name)
    const shape = np?.shape ?? options?.shape ?? expected
    if (!Array.isArray(shape) || shape.some(d=>!Number.isSafeInteger(d)||d<0||d>inputLimit)) {
      throw Error(name+' 的每个维度都需要填入具体的非负整数')
    }
    if (expected && shape.length !== expected.length) throw Error(name+' 输入维数不匹配')
    expected?.forEach((d,i)=>{
      if (typeof d==='string' && d) {
        if (!symbols.has(d)) symbols.set(d,shape[i])
        d=symbols.get(d)
      }
      if (Number.isInteger(d) && shape[i]!==d) throw Error(name+' 第 '+i+' 轴与静态维度或共享动态轴不匹配')
    })
    const count=shape.reduce((n,d)=>n*d,1)
    size += count * types.get(dtype).BYTES_PER_ELEMENT
    if (!Number.isSafeInteger(size)||size>inputLimit) throw Error('输入总大小超过 64 MiB')
    feeds[name]=new ort.Tensor(dtype,np?.data ?? makeData(dtype,count,options,name,random),shape)
  }
  return {feeds,symbols}
}

function checkSize(session,symbols) {
  let total=0
  // ORT Web exposes unresolved -1 dimensions as unsigned wasm32 0xffffffff.
  for (const item of session.outputMetadata) {
    if (!item.isTensor || !types.has(item.type)) throw Error('浏览器暂不支持该输出类型 '+item.type)
    total += item.shape.reduce((n,d)=>n*(symbols.get(d)??(Number.isInteger(d)&&d>=0&&d!==0xffffffff?d:1)), types.get(item.type).BYTES_PER_ELEMENT)
    if (!Number.isSafeInteger(total)||total>traceLimit) throw Error('预估输出超过 512 MiB，请缩小输入')
  }
}

// The Web API may return either encoded half bits or native Float16Array.
function reader(t) {
  const a=t.data
  if (t.type==='float16' && a instanceof Uint16Array) return i=>decodeHalf(a[i])
  if (t.type==='int64'||t.type==='uint64') return i=>Number(a[i])
  return i=>a[i]
}
const safe = x=>Number.isFinite(x)?x:null
function sampleIndices(n, limit) {
  const m=Math.min(n,limit)
  return Array.from({length:m},(_,i)=>Math.floor(i*(n-1)/Math.max(1,m-1)))
}
function summarize(t,budget) {
  const read=reader(t),count=t.data.length
  let min=Infinity,max=-Infinity,mean=0,m2=0
  for (let i=0;i<count;i++) {
    const x=read(i), delta=x-mean
    min=Math.min(min,x)
    max=Math.max(max,x)
    mean+=delta/(i+1)
    m2+=delta*(x-mean)
  }
  return {shape:t.dims,dtype:t.type,count,bytes:t.data.byteLength,
    min:safe(min),max:safe(max),mean:count?safe(mean):null,std:safe(Math.sqrt(m2/count)),
    values:sampleIndices(count,budget).map(i=>safe(read(i)))}
}

function slicePlane({name,row,col,indices,runId:requested}) {
  if (!snapshot || String(requested)!==String(runId)) throw Error('推理结果已更新，请重新读取')
  const t=snapshot.get(name)
  if (!t) throw Error('未找到该张量')
  if (typeof indices==='string') indices=JSON.parse(indices)
  row=Number(row);col=Number(col)
  const shape=t.dims
  if (!Array.isArray(indices)||indices.length!==shape.length||row===col||
      [row,col].some(d=>!Number.isInteger(d)||d<0||d>=shape.length)) throw Error('张量切片的轴选择无效')
  let stride=1,base=0
  const strides=[]
  for (let d=shape.length-1;d>=0;d--) {
    strides[d]=stride
    if (d!==row && d!==col) {
      const index=indices[d]
      if (!Number.isInteger(index)||index<0||index>=shape[d]) throw Error('第 '+d+' 轴索引超出范围')
      base+=index*stride
    }
    stride*=shape[d]
  }
  const rowIndices=sampleIndices(shape[row],512), colIndices=sampleIndices(shape[col],512)
  const read=reader(t),values=[]
  for (const r of rowIndices) for (const c of colIndices) values.push(safe(read(base+r*strides[row]+c*strides[col])))
  return {rows:rowIndices.length,cols:colIndices.length,rowIndices,colIndices,values,runId}
}

async function benchmark(session,feeds) {
  const runs=5,warmup=2,samplesMs=[]
  for (let i=0;i<runs+warmup;i++) {
    const start=performance.now()
    const out=await session.run(feeds)
    if (i>=warmup) samplesMs.push(performance.now()-start)
    for (const t of Object.values(out)) t.dispose()
  }
  return {ms:samplesMs.reduce((a,b)=>a+b,0)/runs,samplesMs,warmup,runs,threads:1,provider:'wasm',events:[]}
}

async function infer(request) {
  const {feeds,symbols}=await feedsFor(request)
  const profiling=request.method==='profile'
  const session=await ort.InferenceSession.create(request.buffer,{
    executionProviders:['wasm'],graphOptimizationLevel:profiling?'all':'disabled',
    enableCpuMemArena:profiling,enableMemPattern:profiling
  })
  let outputs,ms
  try {
    checkSize(session,symbols)
    if (profiling) return await benchmark(session,feeds)
    const start=performance.now()
    outputs=await session.run(feeds)
    ms=performance.now()-start
  } finally {
    await session.release()
  }
  const values=new Map([...Object.entries(feeds),...Object.entries(outputs)])
  const bytes=Object.values(outputs).reduce((total,t)=>total+t.data.byteLength,0)
  if (bytes>traceLimit) throw Error('中间张量累计超过 512 MiB，请缩小输入')
  const budget=Math.min(1024,Math.floor(524288/Math.max(1,values.size)))
  const tensors=Object.create(null)
  for (const [name,t] of values) tensors[name]=summarize(t,budget)
  snapshot=values
  return {ms,tensors,runId:++runId}
}

let queue=Promise.resolve()
self.onmessage=({data})=>{
  queue=queue.then(async()=>{
    try {
      const result=data.method==='plane'?slicePlane(data.options):await infer(data)
      self.postMessage({seq:data.seq,result})
    } catch (error) {
      self.postMessage({seq:data.seq,error:String(error?.message||error).slice(0,700)})
    }
  })
}
