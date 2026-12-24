// forma-webgpu-host.js — what the browser host must do before starting the Swift app, for the Metal shim.
//
// WebGPU device creation is asynchronous, and MTLCreateSystemDefaultDevice() is synchronous, so the host creates
// the device up front:
//
//     import { formaPrepareWebGPU } from "./forma-webgpu-host.js";
//     const gpu = await formaPrepareWebGPU();            // before swift.main()
//     ...instantiate the wasm module...
//     globalThis.__formaWasmMemory = instance.exports.memory;   // optional: zero-copy uploads from Swift memory
//     swift.main();
//
// Contract read by web/Shaders/MetalRuntime.js (embedded in the Metal shim):
//   globalThis.__formaGPU = { adapter, device, info }   (device: GPUDevice; MTLCreateSystemDefaultDevice() returns
//                                                        nil and logs why when it is missing)
//   globalThis.__formaWasmMemory                         (optional WebAssembly.Memory of the app)
//
// The WGSL shaders and manifest are embedded in the wasm binary (web/Shims/Metal/_EmbeddedSources.swift, generated
// by web/Shaders/embed.py), so nothing else has to be fetched.

/** Limits the shaders need above WebGPU's defaults: requested at the adapter's maximum (never above it). */
const WANTED_LIMITS = [
  "maxStorageBuffersPerShaderStage",   // pt_dn_prepare / pt_ao bind 7–8 storage buffers (default 8)
  "maxStorageBufferBindingSize",       // path tracer accumulators: 4 × 16 B × pixels (1080p ≈ 133 MB > default 128 MB)
  "maxBufferSize",                     // the packed accumulator buffer is one allocation (default 256 MB)
  "maxTextureDimension2D",             // high-resolution stills / retina canvases (default 8192)
  "maxComputeInvocationsPerWorkgroup",
  "maxComputeWorkgroupStorageSize",
  "maxBindGroups",
  "maxSampledTexturesPerShaderStage",
  "maxSamplersPerShaderStage",
  "maxUniformBufferBindingSize",
];

export async function formaPrepareWebGPU({ powerPreference = "high-performance" } = {}) {
  if (globalThis.__formaGPU && globalThis.__formaGPU.device) return globalThis.__formaGPU;
  if (!("gpu" in navigator)) {
    console.error("[Forma] WebGPU is not available in this browser: 3D views will not render");
    return null;
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference });
  if (!adapter) {
    console.error("[Forma] no WebGPU adapter");
    return null;
  }
  const requiredLimits = {};
  for (const k of WANTED_LIMITS) if (k in adapter.limits) requiredLimits[k] = adapter.limits[k];
  const requiredFeatures = [];
  for (const f of ["float32-filterable", "rg11b10ufloat-renderable"]) if (adapter.features.has(f)) requiredFeatures.push(f);
  const device = await adapter.requestDevice({ requiredLimits, requiredFeatures });
  device.lost.then((info) => console.error("[Forma] WebGPU device lost:", info.reason, info.message));
  const info = adapter.info || {};
  globalThis.__formaGPU = { adapter, device, info };
  return globalThis.__formaGPU;
}
