// Boots the Swift app: restores the file system, streams the wasm module and starts the Swift runtime.
import { SwiftRuntime } from "./runtime.mjs";
import { BrowserFS, WASI } from "./wasi.js";
import { formaPrepareWebGPU } from "./forma-webgpu-host.js";

const splash = document.getElementById("splash");
const bar = document.getElementById("splash-bar");
const setProgress = f => { if (bar) bar.style.transform = `scaleX(${Math.max(0.02, Math.min(1, f))})`; };

// The last lines Swift wrote to stderr (a fatalError's message comes just before the trap).
const stderrTail = [];
function fail(e) {
  console.error(e);
  const msg = document.getElementById("splash-msg");
  if (msg) {
    msg.textContent = "起動できませんでした / Could not start: " + (e && e.message ? e.message : e) +
      (stderrTail.length ? "\n" + stderrTail.slice(-6).join("\n") : "") +
      ("gpu" in navigator ? (globalThis.__formaGPU ? "" : "\n(WebGPU: no device)") : "\n(WebGPU: not available)") +
      (e && e.stack ? "\n\n" + String(e.stack).split("\n").slice(0, 12).join("\n") : "");
    msg.style.whiteSpace = "pre-wrap";
    msg.style.display = "block";
  }
}
addEventListener("error", e => console.error(e.error || e.message));
addEventListener("unhandledrejection", e => console.error(e.reason));

async function fetchWithProgress(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const total = Number(res.headers.get("x-content-length") || res.headers.get("content-length") || 0);
  if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length; setProgress(0.1 + 0.8 * got / total);
  }
  const out = new Uint8Array(got); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

async function main() {
  // The GPU device is requested before Swift starts (MTLCreateSystemDefaultDevice is synchronous).
  const gpuReady = ("gpu" in navigator) ? formaPrepareWebGPU().catch(e => { console.error(e); return null; })
                                        : (console.warn("WebGPU is not available in this browser"), Promise.resolve(null));
  const fs = new BrowserFS();
  await fs.open();
  for (const d of ["/home/user/Documents", "/home/user/Library/Caches", "/home/user/Library/Application Support", "/home/user/Library/Preferences", "/tmp", "/app"]) fs.mkdirp(d);
  globalThis.__formaFS = fs;
  setProgress(0.08);

  const config = await (await fetch("build.json", { cache: "no-store" })).json().catch(() => ({ wasm: "app.wasm" }));
  // The app bundle (same layout as the iOS .app): Info.plist and resources, read through Bundle.main.
  const bundle = config.bundle || "/app/Forma.app";
  fs.mkdirp(bundle);
  if (config.infoPlist) fs.writeFile(bundle + "/Info.plist", new TextEncoder().encode(config.infoPlist));
  const lazy = (config.assets || []).map(a => fs.addLazy(bundle + "/" + a.path, a.url, a.size));
  // bundle fonts are also page fonts under their PostScript names (Font.custom previews); loaded on first use
  for (const a of config.assets || []) {
    if (a.font) { try { document.fonts.add(new FontFace(a.font, `url(${a.url})`)); } catch (e) { console.warn(e); } }
  }
  const bytes = await fetchWithProgress(config.wasm || "app.wasm");
  setProgress(0.92);

  const wasi = new WASI({
    fs,
    stderr: s => { console.error(s); stderrTail.push(s); if (stderrTail.length > 40) stderrTail.shift(); },
    args: [bundle + "/Forma"],
    env: { HOME: "/home/user", TMPDIR: "/tmp", CFFIXED_USER_HOME: "/home/user", FORMA_WEB: "1", LANG: (navigator.language || "ja").replace("-", "_") + ".UTF-8",
           FORMA_LANGS: (navigator.languages || [navigator.language || "ja"]).join(","),
           FORMA_LOCALE: (navigator.language || "ja-JP").replace("-", "_"),
           TZ: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
  });
  const swift = new SwiftRuntime();
  const unexpected = () => { throw new Error("BridgeJS is not used"); };
  const bjs = new Proxy({}, { get: () => unexpected });
  const instance = await WebAssembly.instantiate(await WebAssembly.compile(bytes), {
    javascript_kit: swift.wasmImports,
    wasi_snapshot_preview1: wasi.wasiImport,
    bjs,
  });
  if (instance.exports.swjs_library_version) swift.setInstance(instance);
  globalThis.__formaWasmMemory = instance.exports.memory;
  if (!(await gpuReady)) {
    // the app draws with Metal, which runs on WebGPU here: without a GPU device it cannot start
    const e = new Error("このブラウザでは WebGPU が使えません。iPadOS 26 以降の Safari で開いてください。 / WebGPU is not available in this browser.");
    e.stack = "";
    throw e;
  }
  wasi.initialize(instance);
  setProgress(1);
  globalThis.__formaSwift = swift;
  if (instance.exports.swjs_library_version) swift.main(); else instance.exports.__main_argc_argv?.(0, 0);
  requestAnimationFrame(() => { if (splash) { splash.style.opacity = "0"; setTimeout(() => splash.remove(), 300); } });
  // Resources arrive in the background once the app is up (the service worker keeps them for offline use);
  // anything needed sooner is fetched on first read.
  const idle = globalThis.requestIdleCallback || (f => setTimeout(f, 200));
  idle(async () => { for (const n of lazy) { try { await n.prefetch(); } catch (e) { console.warn(e); } } });
}

main().catch(fail);
