# NeuralScope 网页版

[在线体验](https://naruto774.github.io/NeuralScope/) · [English](README.md)

拖入一个 ONNX 文件，查看三维网络结构、导读、执行顺序和真实张量。网页在浏览器中解析模型，推理由独立的 Web Worker 运行。无需 Python 后端、账号或 AI 接口。模型和输入文件留在浏览器内存中。首次推理会从本站加载约 15 MB 的 WASM 运行库。

![NeuralScope 导读视图展示并行卷积、拼接与残差汇合](docs/preview.png)

## 使用

1. 选择「导入 ONNX」或拖入可信的内嵌权重模型。只看计算图可点「仅阅读结构」。
2. 打开「导读」了解设计特点。点击阶段条可查看输入输出和维度变化，展开后可定位原始算子。用途、模块与阶段均由离线规则推断。
3. 在「输入与推理」中设置动态维度，或选择与输入同名的数值型 NPZ 数组。NPZ 覆盖相应输入。请自行对齐模型预处理。生成输入仅用于检查计算。
4. 「执行」按拓扑顺序播放。「张量」对照当前输出和直接输入。动画用于解释计算步骤。性能页以原始模型预热两次、计时五次，报告浏览器单线程 WASM 耗时，不提供逐算子耗时。
5. 可用 [匿名测试图](tests/anonymous.onnx) 验证。将输入设为全一，输出 t13 的第一项应约为 0.18407。该测试图使用随机权重，无真实类别含义。

## 开发与静态部署

建议使用 Node.js 24。首次执行 `npm ci`，再运行 `npm run dev`。单元测试使用 `npm test`。集成测试使用 `npm run test:browser`，需要已安装 Chrome，可用 CHROME 环境变量指定 Chromium 路径。

执行 `npm run build` 生成 dist 目录，运行 `npm run preview` 可预览。发布时仅托管 dist 内的文件，保留 licenses 目录。静态站点支持子路径，服务器需以 application/wasm 提供 WASM 文件。请通过 HTTP 或 HTTPS 访问，勿双击 HTML 打开。[GitHub Actions 检查模板](docs/check.yml.example) 默认未启用。放入 `.github/workflows/check.yml` 后可自动运行测试，不会发布网站。

## 范围和限制

已测试桌面 Chrome。三维画面使用 WebGL，推理依赖 WebAssembly SIMD。仅支持单文件内嵌权重模型，文件上限 256 MiB，顶层节点上限 5,000，输入合计 64 MiB，采集中间输出累计上限 512 MiB。该上限不代表浏览器实际峰值内存。请只运行可信模型。涉及敏感数据时建议自行检查源码并在本机托管。

静态形状推断只覆盖部分算子。模型可能可以阅读，但由于动态尺寸、算子或数据类型限制而无法运行。中间输出只采集顶层图。MACs 仅估算支持的 Conv、MatMul 和 Gemm。项目代码采用 MIT 许可，第三方组件见 [许可与归属](public/licenses/)。
