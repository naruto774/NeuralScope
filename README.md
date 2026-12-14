# NeuralScope

[Open NeuralScope](https://naruto774.github.io/NeuralScope/) · [中文说明](README.zh-CN.md)

Explore ONNX graphs in 3D. Follow a tensor through a branch, expand a repeated block, and compare intermediate activations using the same input. The current interface is in Simplified Chinese.

NeuralScope is a static site. It parses the selected model in the browser and runs ONNX Runtime Web in a dedicated worker. The app has no inference server, analytics, hosted fonts or AI service. Static assets, including the WASM binary, are loaded from the site hosting the app. The app does not upload your model or input files.

![NeuralScope tracing a residual network with parallel convolution branches](docs/preview.png)

## Run locally

Use Node.js 22.12+ or 24 and npm.

```sh
npm ci
npm run dev
```

Open the URL printed by Vite. Click **导入 ONNX** or drop a trusted, single-file model onto the page. Choose **仅阅读结构** to skip inference. To inspect real values, set dynamic dimensions and provide inputs in **输入与推理**. Numeric NPZ arrays should use the ONNX input names as keys. Use the same preprocessing as the original model.

For a quick check, load [tests/anonymous.onnx](tests/anonymous.onnx), a small synthetic network with random weights. Choose **全一** for its input and run inference. Its five scores start with 0.18407. This file exercises branching, concatenation and residual addition and has no real-world classification meaning.

| View | Purpose |
| --- | --- |
| 架构 | Navigate modules, repeated blocks and graph outputs. |
| 执行 | Follow the topological order and jump between branches. |
| 算子 | Inspect original nodes, parameters and tensor slices. |
| 张量 | Compare the selected output with its immediate inputs. |
| 导读 | Follow up to ten stages with evidence for recognized structures. |

## Build and verify

```sh
npm test
npm run test:browser
npm run preview
```

The browser test builds the site, runs it under a URL subpath and checks inference, views, timing and the request log. It uses an installed Chrome browser. Set the CHROME environment variable to use another Chromium executable.

The optional [GitHub Actions template](docs/check.yml.example) is inactive. Copy it to `.github/workflows/check.yml` to run tests on pushes and pull requests.

To deploy, run `npm run build` and serve only `dist/` over HTTP or HTTPS. Relative asset paths support project subdirectories. Serve .wasm as application/wasm. Opening index.html via file:// is unsupported. No Node.js process or Python environment is required on a static host. Keep the licenses directory in the deployed site.

## Scope

- Desktop Chrome is the tested target. WebGL is used for 3D rendering. Inference uses single-threaded WebAssembly with SIMD.
- Only embedded weights are supported. Files are limited to 256 MiB and 5,000 top-level nodes. Inputs are limited to 64 MiB and captured outputs to 512 MiB. These checks do not bound peak memory. Run only trusted models. A graph can be readable even if inference is unsupported.
- Capture requests intermediate outputs of the top-level graph. Large dynamic tensors, unsupported kernels or data types may prevent capture. Timing uses the original graph with two warmups and five runs. It measures browser execution, without per-operator timing.
- Architecture labels and suggested uses are heuristics. MAC estimates cover supported dense Conv, MatMul and Gemm operations. Playback is illustrative and does not measure kernel scheduling.
- Files are held in browser memory. For sensitive models, build from reviewed source and serve locally.

## License

MIT for NeuralScope code. See [LICENSE](LICENSE) and [third-party notices](public/licenses/). The build also generates a dependency license report.
