// Minimal WASI preview1 for the browser: an in-memory file system persisted to IndexedDB.
// Files under PERSIST_ROOTS are saved (debounced) and restored at start-up, so documents survive reloads.

const E = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, NOTSUP: 58, SPIPE: 70 };
const FT = { UNKNOWN: 0, CHAR: 2, DIR: 3, FILE: 4 };
const enc = new TextEncoder(), dec = new TextDecoder();

class FileNode {
  constructor(data) { this.data = data || new Uint8Array(0); this.size = this.data.length; this.mtime = BigInt(Date.now()) * 1000000n; this.ino = FileNode.next++; }
  ensure(n) {
    if (n <= this.data.length) return;
    const nd = new Uint8Array(Math.max(n, this.data.length * 2, 64));
    nd.set(this.data.subarray(0, this.size)); this.data = nd;
  }
  bytes() { return this.data.subarray(0, this.size); }
}
FileNode.next = 1;

// Synchronous binary GET (the Swift side reads files synchronously). Works on the main thread through the
// x-user-defined charset, which maps every byte to one UTF-16 unit.
function fetchSync(url) {
  const x = new XMLHttpRequest();
  x.open("GET", url, false);
  x.overrideMimeType("text/plain; charset=x-user-defined");
  x.send();
  if (x.status !== 200 && x.status !== 0) throw new Error(`${url}: HTTP ${x.status}`);
  const t = x.responseText, out = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i) & 0xff;
  return out;
}

/// A read-only bundle resource whose bytes are fetched on first use (or earlier by prefetch()), so the app
/// sees every resource as a plain file without the page downloading all of them before start-up.
class LazyFileNode extends FileNode {
  constructor(url, size) { super(new Uint8Array(0)); this._d = null; this.url = url; this.size = size; }
  get data() {
    if (!this._d) { const d = fetchSync(this.url); this._d = d; this.size = d.length; }
    return this._d;
  }
  set data(v) { this._d = v; }
  get loaded() { return !!this._d; }
  async prefetch() {
    if (this._d) return;
    const r = await fetch(this.url);
    if (!r.ok) throw new Error(`${this.url}: HTTP ${r.status}`);
    const d = new Uint8Array(await r.arrayBuffer());
    if (!this._d) { this._d = d; this.size = d.length; }
  }
}
class DirNode { constructor() { this.entries = new Map(); this.mtime = BigInt(Date.now()) * 1000000n; this.ino = FileNode.next++; } }

export class BrowserFS {
  constructor() { this.root = new DirNode(); this.dirty = new Set(); this.removed = new Set(); this.timer = 0; this.db = null; }
  static PERSIST_ROOTS = ["/home/"];
  persists(path) { return BrowserFS.PERSIST_ROOTS.some(r => path.startsWith(r)); }
  split(path) { return path.split("/").filter(p => p && p !== "."); }
  normalize(path) {
    const out = [];
    for (const p of this.split(path)) { if (p === "..") out.pop(); else out.push(p); }
    return "/" + out.join("/");
  }
  lookup(path) {
    let n = this.root;
    for (const p of this.split(this.normalize(path))) {
      if (!(n instanceof DirNode)) return null;
      n = n.entries.get(p); if (!n) return null;
    }
    return n;
  }
  parentOf(path) {
    const parts = this.split(this.normalize(path));
    const name = parts.pop();
    let n = this.root;
    for (const p of parts) { if (!(n instanceof DirNode)) return [null, name]; n = n.entries.get(p); if (!n) return [null, name]; }
    return [n instanceof DirNode ? n : null, name];
  }
  mkdirp(path) {
    let n = this.root;
    for (const p of this.split(this.normalize(path))) {
      let c = n.entries.get(p);
      if (!c) { c = new DirNode(); n.entries.set(p, c); }
      n = c;
    }
    return n;
  }
  markDirty(path) {
    path = this.normalize(path);
    if (!this.persists(path)) return;
    this.dirty.add(path); this.removed.delete(path);
    this.schedule();
  }
  markRemoved(path) {
    path = this.normalize(path);
    if (!this.persists(path)) return;
    this.removed.add(path); this.dirty.delete(path);
    this.schedule();
  }
  schedule() { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), 400); }

  // --- IndexedDB persistence ---
  async open() {
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open("forma-fs", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("files");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    try { await navigator.storage?.persist?.(); } catch {}
    const tx = this.db.transaction("files", "readonly");
    const store = tx.objectStore("files");
    await new Promise((res, rej) => {
      const c = store.openCursor();
      c.onsuccess = () => {
        const cur = c.result; if (!cur) return res();
        const path = cur.key, v = cur.value;
        if (v.dir) this.mkdirp(path);
        else {
          const [dir, name] = this.parentOf(path);
          const d = dir || this.mkdirp(path.slice(0, path.lastIndexOf("/")) || "/");
          const f = new FileNode(new Uint8Array(v.data)); f.mtime = BigInt(v.mtime || 0);
          d.entries.set(name, f);
        }
        cur.continue();
      };
      c.onerror = () => rej(c.error);
    });
    // the app gets a chance to write (settings, autosave) before the file system is written to IndexedDB
    const flushAll = () => { try { globalThis.__formaBeforeFlush?.(); } catch (e) { console.error(e); } return this.flush(); };
    this.flushAll = flushAll;
    addEventListener("pagehide", flushAll);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushAll(); });
  }
  flush() {
    clearTimeout(this.timer);
    if (!this.db || (!this.dirty.size && !this.removed.size)) return Promise.resolve();
    const tx = this.db.transaction("files", "readwrite");
    const store = tx.objectStore("files");
    for (const p of this.removed) {
      store.delete(p);
      store.delete(IDBKeyRange.bound(p + "/", p + "/\uffff"));
    }
    for (const p of this.dirty) {
      const n = this.lookup(p);
      if (n instanceof FileNode) store.put({ data: n.bytes().slice().buffer, mtime: Number(n.mtime) }, p);
      else if (n instanceof DirNode) store.put({ dir: true }, p);
    }
    this.dirty.clear(); this.removed.clear();
    return new Promise(res => { tx.oncomplete = res; tx.onerror = res; });
  }
  // Helpers for JS-side code (imports/exports through the browser).
  writeFile(path, bytes) {
    const d = this.mkdirp(path.slice(0, path.lastIndexOf("/")) || "/");
    const name = path.slice(path.lastIndexOf("/") + 1);
    d.entries.set(name, new FileNode(bytes));
    this.markDirty(path);
  }
  readFile(path) { const n = this.lookup(path); return n instanceof FileNode ? n.bytes() : null; }
  /// Places a bundle resource fetched from `url` on first read. Never persisted (lives outside PERSIST_ROOTS).
  addLazy(path, url, size) {
    const d = this.mkdirp(path.slice(0, path.lastIndexOf("/")) || "/");
    const n = new LazyFileNode(url, size);
    d.entries.set(path.slice(path.lastIndexOf("/") + 1), n);
    return n;
  }
}

class Fd {
  constructor(kind, node, path, append = false) { this.kind = kind; this.node = node; this.path = path; this.pos = 0n; this.append = append; this.dirCookie = 0; }
}

export class WASI {
  constructor({ fs, args = ["forma"], env = {}, stdout = s => console.log(s), stderr = s => console.error(s) }) {
    this.fs = fs; this.args = args; this.env = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    this.fds = [new Fd("stdin"), new Fd("stdout"), new Fd("stderr"), new Fd("dir", fs.root, "/")];
    this.preopenName = "/";
    this.lineOut = [stdout, stderr].map(f => { let buf = ""; return s => { buf += s; let i; while ((i = buf.indexOf("\n")) >= 0) { f(buf.slice(0, i)); buf = buf.slice(i + 1); } }; });
    this.inst = null;
    this.wasiImport = this.makeImports();
  }
  initialize(instance) { this.inst = instance; instance.exports._initialize?.(); }
  setInstance(instance) { this.inst = instance; }
  get mem() { return new DataView(this.inst.exports.memory.buffer); }
  get u8() { return new Uint8Array(this.inst.exports.memory.buffer); }
  str(ptr, len) { return dec.decode(this.u8.subarray(ptr, ptr + len)); }
  alloc(fd) { let i = this.fds.indexOf(undefined, 4); if (i < 0) i = this.fds.length; this.fds[i] = fd; return i; }
  resolve(dirfd, ptr, len) {
    const base = this.fds[dirfd];
    if (!base || base.kind !== "dir") return null;
    const rel = this.str(ptr, len);
    return this.fs.normalize(rel.startsWith("/") ? rel : base.path + "/" + rel);
  }
  filestat(ptr, node) {
    const m = this.mem;
    m.setBigUint64(ptr, 0n, true);
    m.setBigUint64(ptr + 8, BigInt(node ? node.ino : 0), true);
    m.setUint8(ptr + 16, node instanceof DirNode ? FT.DIR : node instanceof FileNode ? FT.FILE : FT.CHAR);
    m.setBigUint64(ptr + 24, 1n, true);
    m.setBigUint64(ptr + 32, BigInt(node instanceof FileNode ? node.size : 0), true);
    const t = node ? node.mtime : 0n;
    m.setBigUint64(ptr + 40, t, true); m.setBigUint64(ptr + 48, t, true); m.setBigUint64(ptr + 56, t, true);
  }
  makeImports() {
    const self = this;
    const iovs = (ptr, n) => { const m = self.mem, out = []; for (let i = 0; i < n; i++) out.push([m.getUint32(ptr + i * 8, true), m.getUint32(ptr + i * 8 + 4, true)]); return out; };
    return {
      args_sizes_get(c, s) { const m = self.mem; m.setUint32(c, self.args.length, true); m.setUint32(s, self.args.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
      args_get(argv, buf) { const m = self.mem, u = self.u8; for (const a of self.args) { m.setUint32(argv, buf, true); argv += 4; const b = enc.encode(a); u.set(b, buf); u[buf + b.length] = 0; buf += b.length + 1; } return 0; },
      environ_sizes_get(c, s) { const m = self.mem; m.setUint32(c, self.env.length, true); m.setUint32(s, self.env.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
      environ_get(envp, buf) { const m = self.mem, u = self.u8; for (const a of self.env) { m.setUint32(envp, buf, true); envp += 4; const b = enc.encode(a); u.set(b, buf); u[buf + b.length] = 0; buf += b.length + 1; } return 0; },
      clock_res_get(id, ptr) { self.mem.setBigUint64(ptr, 1000n, true); return 0; },
      clock_time_get(id, prec, ptr) {
        const ns = id === 0 ? BigInt(Date.now()) * 1000000n + BigInt(Math.floor((performance.now() % 1) * 1e6))
                            : BigInt(Math.round(performance.now() * 1e6));
        self.mem.setBigUint64(ptr, ns, true); return 0;
      },
      random_get(ptr, len) { const u = self.u8; for (let o = 0; o < len; o += 65536) crypto.getRandomValues(u.subarray(ptr + o, ptr + Math.min(len, o + 65536))); return 0; },
      proc_exit(code) { throw new Error(`exit(${code})`); },
      proc_raise() { return E.NOSYS; },
      sched_yield() { return 0; },
      poll_oneoff(inp, out, n, neventsPtr) { self.mem.setUint32(neventsPtr, 0, true); return 0; },
      fd_prestat_get(fd, ptr) {
        if (fd !== 3) return E.BADF;
        const m = self.mem; m.setUint8(ptr, 0); m.setUint32(ptr + 4, enc.encode(self.preopenName).length, true); return 0;
      },
      fd_prestat_dir_name(fd, ptr, len) { if (fd !== 3) return E.BADF; self.u8.set(enc.encode(self.preopenName).subarray(0, len), ptr); return 0; },
      fd_fdstat_get(fd, ptr) {
        const f = self.fds[fd]; if (!f) return E.BADF;
        const m = self.mem;
        m.setUint8(ptr, f.kind === "dir" ? FT.DIR : f.kind === "file" ? FT.FILE : FT.CHAR);
        m.setUint16(ptr + 2, f.append ? 1 : 0, true);
        m.setBigUint64(ptr + 8, 0xFFFFFFFFFFFFFFFFn, true); m.setBigUint64(ptr + 16, 0xFFFFFFFFFFFFFFFFn, true);
        return 0;
      },
      fd_fdstat_set_flags(fd, flags) { const f = self.fds[fd]; if (!f) return E.BADF; f.append = !!(flags & 1); return 0; },
      fd_fdstat_set_rights() { return 0; },
      fd_write(fd, iovPtr, n, nwritten) {
        const f = self.fds[fd]; if (!f) return E.BADF;
        let total = 0; const u = self.u8;
        for (const [p, l] of iovs(iovPtr, n)) {
          if (fd === 1 || fd === 2) self.lineOut[fd - 1](dec.decode(u.subarray(p, p + l)));
          else if (f.kind === "file") {
            const node = f.node;
            if (f.append) f.pos = BigInt(node.size);
            const pos = Number(f.pos);
            node.ensure(pos + l); node.data.set(u.subarray(p, p + l), pos);
            node.size = Math.max(node.size, pos + l); f.pos += BigInt(l);
            node.mtime = BigInt(Date.now()) * 1000000n;
          } else return E.BADF;
          total += l;
        }
        if (f.kind === "file") self.fs.markDirty(f.path);
        self.mem.setUint32(nwritten, total, true); return 0;
      },
      fd_pwrite(fd, iovPtr, n, offset, nwritten) {
        const f = self.fds[fd]; if (!f || f.kind !== "file") return E.BADF;
        const save = f.pos, app = f.append; f.pos = offset; f.append = false;
        const r = self.wasiImport.fd_write(fd, iovPtr, n, nwritten); f.pos = save; f.append = app; return r;
      },
      fd_read(fd, iovPtr, n, nread) {
        const f = self.fds[fd]; if (!f) return E.BADF;
        if (fd === 0) { self.mem.setUint32(nread, 0, true); return 0; }
        if (f.kind !== "file") return E.ISDIR;
        let total = 0; const u = self.u8, node = f.node;
        for (const [p, l] of iovs(iovPtr, n)) {
          const pos = Number(f.pos), k = Math.max(0, Math.min(l, node.size - pos));
          u.set(node.data.subarray(pos, pos + k), p); f.pos += BigInt(k); total += k;
          if (k < l) break;
        }
        self.mem.setUint32(nread, total, true); return 0;
      },
      fd_pread(fd, iovPtr, n, offset, nread) {
        const f = self.fds[fd]; if (!f || f.kind !== "file") return E.BADF;
        const save = f.pos; f.pos = offset; const r = self.wasiImport.fd_read(fd, iovPtr, n, nread); f.pos = save; return r;
      },
      fd_seek(fd, off, whence, out) {
        const f = self.fds[fd]; if (!f) return E.BADF; if (f.kind !== "file") return E.SPIPE;
        const base = whence === 0 ? 0n : whence === 1 ? f.pos : BigInt(f.node.size);
        const np = base + off; if (np < 0n) return E.INVAL;
        f.pos = np; self.mem.setBigUint64(out, np, true); return 0;
      },
      fd_tell(fd, out) { const f = self.fds[fd]; if (!f) return E.BADF; self.mem.setBigUint64(out, f.pos, true); return 0; },
      fd_close(fd) { if (fd < 4) return 0; if (!self.fds[fd]) return E.BADF; self.fds[fd] = undefined; return 0; },
      fd_sync() { self.fs.schedule(); return 0; },
      fd_datasync() { self.fs.schedule(); return 0; },
      fd_advise() { return 0; },
      fd_allocate(fd, off, len) { const f = self.fds[fd]; if (!f || f.kind !== "file") return E.BADF; const n = Number(off + len); f.node.ensure(n); f.node.size = Math.max(f.node.size, n); return 0; },
      fd_filestat_get(fd, ptr) { const f = self.fds[fd]; if (!f) return E.BADF; self.filestat(ptr, f.node); return 0; },
      fd_filestat_set_size(fd, size) {
        const f = self.fds[fd]; if (!f || f.kind !== "file") return E.BADF;
        const n = Number(size); f.node.ensure(n); if (n > f.node.size) f.node.data.fill(0, f.node.size, n); f.node.size = n;
        self.fs.markDirty(f.path); return 0;
      },
      fd_filestat_set_times(fd, at, mt, flags) { const f = self.fds[fd]; if (!f) return E.BADF; if (f.node) f.node.mtime = (flags & 8) ? BigInt(Date.now()) * 1000000n : mt; return 0; },
      fd_renumber(from, to) { if (!self.fds[from]) return E.BADF; self.fds[to] = self.fds[from]; self.fds[from] = undefined; return 0; },
      fd_readdir(fd, buf, len, cookie, used) {
        const f = self.fds[fd]; if (!f || f.kind !== "dir") return E.BADF;
        const entries = [[".", f.node], ["..", f.node], ...f.node.entries];
        const m = self.mem, u = self.u8; let off = 0;
        for (let i = Number(cookie); i < entries.length; i++) {
          const [name, node] = entries[i]; const nb = enc.encode(name);
          const head = new DataView(new ArrayBuffer(24));
          head.setBigUint64(0, BigInt(i + 1), true); head.setBigUint64(8, BigInt(node.ino), true);
          head.setUint32(16, nb.length, true); head.setUint8(20, node instanceof DirNode ? FT.DIR : FT.FILE);
          const rec = new Uint8Array(24 + nb.length); rec.set(new Uint8Array(head.buffer)); rec.set(nb, 24);
          const k = Math.min(rec.length, len - off); u.set(rec.subarray(0, k), buf + off); off += k;
          if (off >= len) break;
        }
        m.setUint32(used, off, true); return 0;
      },
      path_open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInh, fdflags, outFd) {
        const path = self.resolve(dirfd, pathPtr, pathLen); if (path == null) return E.BADF;
        let node = self.fs.lookup(path);
        const CREAT = 1, DIRECTORY = 2, EXCL = 4, TRUNC = 8;
        if (node && (oflags & EXCL) && (oflags & CREAT)) return E.EXIST;
        if (!node) {
          if (!(oflags & CREAT)) return E.NOENT;
          const [dir, name] = self.fs.parentOf(path); if (!dir) return E.NOENT;
          node = new FileNode(); dir.entries.set(name, node); dir.mtime = node.mtime; self.fs.markDirty(path);
        }
        if ((oflags & DIRECTORY) && !(node instanceof DirNode)) return E.NOTDIR;
        if (node instanceof FileNode && (oflags & TRUNC)) { node.size = 0; node.data = new Uint8Array(0); self.fs.markDirty(path); }
        const fd = new Fd(node instanceof DirNode ? "dir" : "file", node, path, !!(fdflags & 1));
        self.mem.setUint32(outFd, self.alloc(fd), true); return 0;
      },
      path_filestat_get(dirfd, flags, pathPtr, pathLen, ptr) {
        const path = self.resolve(dirfd, pathPtr, pathLen); if (path == null) return E.BADF;
        const node = self.fs.lookup(path); if (!node) return E.NOENT;
        self.filestat(ptr, node); return 0;
      },
      path_filestat_set_times(dirfd, flags, pathPtr, pathLen, at, mt, fl) {
        const path = self.resolve(dirfd, pathPtr, pathLen); const node = path && self.fs.lookup(path); if (!node) return E.NOENT;
        node.mtime = (fl & 8) ? BigInt(Date.now()) * 1000000n : mt; return 0;
      },
      path_create_directory(dirfd, pathPtr, pathLen) {
        const path = self.resolve(dirfd, pathPtr, pathLen); if (path == null) return E.BADF;
        if (self.fs.lookup(path)) return E.EXIST;
        const [dir, name] = self.fs.parentOf(path); if (!dir) return E.NOENT;
        dir.entries.set(name, new DirNode()); self.fs.markDirty(path); return 0;
      },
      path_remove_directory(dirfd, pathPtr, pathLen) {
        const path = self.resolve(dirfd, pathPtr, pathLen); const node = path && self.fs.lookup(path);
        if (!node) return E.NOENT; if (!(node instanceof DirNode)) return E.NOTDIR; if (node.entries.size) return E.NOTEMPTY;
        const [dir, name] = self.fs.parentOf(path); dir.entries.delete(name); self.fs.markRemoved(path); return 0;
      },
      path_unlink_file(dirfd, pathPtr, pathLen) {
        const path = self.resolve(dirfd, pathPtr, pathLen); const node = path && self.fs.lookup(path);
        if (!node) return E.NOENT; if (node instanceof DirNode) return E.ISDIR;
        const [dir, name] = self.fs.parentOf(path); dir.entries.delete(name); self.fs.markRemoved(path); return 0;
      },
      path_rename(fd1, p1, l1, fd2, p2, l2) {
        const a = self.resolve(fd1, p1, l1), b = self.resolve(fd2, p2, l2); if (a == null || b == null) return E.BADF;
        const node = self.fs.lookup(a); if (!node) return E.NOENT;
        const [da, na] = self.fs.parentOf(a), [db, nb] = self.fs.parentOf(b); if (!db) return E.NOENT;
        const existing = db.entries.get(nb);
        if (existing instanceof DirNode && existing.entries.size) return E.NOTEMPTY;
        da.entries.delete(na); db.entries.set(nb, node);
        self.fs.markRemoved(a);
        const mark = (n, p) => { self.fs.markDirty(p); if (n instanceof DirNode) for (const [k, c] of n.entries) mark(c, p + "/" + k); };
        mark(node, b);
        return 0;
      },
      path_link() { return E.NOTSUP; },
      path_symlink() { return E.NOTSUP; },
      path_readlink() { return E.INVAL; },
      sock_accept() { return E.NOSYS; }, sock_recv() { return E.NOSYS; }, sock_send() { return E.NOSYS; }, sock_shutdown() { return E.NOSYS; },
    };
  }
}
