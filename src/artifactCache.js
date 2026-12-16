'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE_SCHEMA_VERSION = 1;

/**
 * Compute a deterministic SHA-256 hash over a set of HDL source files (using
 * actual file contents when readable, or stat metadata as fallback) combined
 * with operation metadata (kind, topModule, language standards, tool args, etc.).
 */
function computeFilesHash({ kind = 'generic', topModule = '', files = [], inlineText = null, extra = {} } = {}) {
  const hash = crypto.createHash('sha256');
  hash.update(`schema:${CACHE_SCHEMA_VERSION}\0kind:${kind}\0top:${topModule}\0`);
  hash.update(`extra:${stableStringify(extra)}\0`);

  if (typeof inlineText === 'string') {
    hash.update(`inline:${inlineText.length}\0`);
    hash.update(inlineText);
    hash.update('\0');
  }

  const normalized = Array.from(new Set((files || []).filter(Boolean).map(f => path.resolve(f)))).sort();
  for (const abs of normalized) {
    hash.update(`file:${abs}\0`);
    try {
      const buf = fs.readFileSync(abs);
      hash.update(`len:${buf.length}\0`);
      hash.update(buf);
      hash.update('\0');
    } catch (_) {
      hash.update('missing\0');
    }
  }

  return hash.digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * Two-tier (in-memory + persistent disk JSON) LRU cache for expensive HDL
 * elaboration graphs, gate-level synthesis stats, and Graphviz dot layouts.
 */
class ArtifactCache {
  constructor({ cacheDir = '', maxMemoryEntries = 32, maxDiskEntries = 64 } = {}) {
    this.cacheDir = cacheDir || path.join(os.tmpdir(), 'rtl-studio-cache');
    this.maxMemoryEntries = Math.max(4, maxMemoryEntries);
    this.maxDiskEntries = Math.max(8, maxDiskEntries);
    this.mem = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  _filePathForKey(key) {
    const safe = String(key).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    return path.join(this.cacheDir, `${safe}.json`);
  }

  get(key) {
    if (!key) return null;
    if (this.mem.has(key)) {
      const val = this.mem.get(key);
      // Refresh LRU order
      this.mem.delete(key);
      this.mem.set(key, val);
      this.hits++;
      return val;
    }

    const fp = this._filePathForKey(key);
    try {
      if (!fs.existsSync(fp)) {
        this.misses++;
        return null;
      }
      const raw = fs.readFileSync(fp, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.schema !== CACHE_SCHEMA_VERSION || parsed.key !== key) {
        this.misses++;
        return null;
      }
      // Touch mtime for LRU pruning on disk
      const now = new Date();
      try { fs.utimesSync(fp, now, now); } catch (_) {}
      this._putMemory(key, parsed.value);
      this.hits++;
      return parsed.value;
    } catch (_) {
      this.misses++;
      return null;
    }
  }

  set(key, value) {
    if (!key || value === undefined) return;
    this._putMemory(key, value);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const fp = this._filePathForKey(key);
      const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
      const payload = JSON.stringify({
        schema: CACHE_SCHEMA_VERSION,
        key,
        savedAt: Date.now(),
        value
      });
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, fp);
      this._pruneDisk();
    } catch (_) {
      // Non-fatal: in-memory cache still holds the entry
    }
  }

  delete(key) {
    if (!key) return;
    this.mem.delete(key);
    try {
      const fp = this._filePathForKey(key);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch (_) {}
  }

  clear() {
    this.mem.clear();
    try {
      if (!fs.existsSync(this.cacheDir)) return;
      for (const name of fs.readdirSync(this.cacheDir)) {
        if (name.endsWith('.json') || name.endsWith('.tmp')) {
          try { fs.unlinkSync(path.join(this.cacheDir, name)); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  stats() {
    return {
      memoryEntries: this.mem.size,
      hits: this.hits,
      misses: this.misses,
      cacheDir: this.cacheDir
    };
  }

  _putMemory(key, value) {
    if (this.mem.has(key)) this.mem.delete(key);
    this.mem.set(key, value);
    while (this.mem.size > this.maxMemoryEntries) {
      const oldestKey = this.mem.keys().next().value;
      this.mem.delete(oldestKey);
    }
  }

  _pruneDisk() {
    try {
      const entries = fs.readdirSync(this.cacheDir)
        .filter(n => n.endsWith('.json'))
        .map(n => {
          const full = path.join(this.cacheDir, n);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch (_) {
            return null;
          }
        })
        .filter(Boolean);
      if (entries.length <= this.maxDiskEntries) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toRemove = entries.length - this.maxDiskEntries;
      for (let i = 0; i < toRemove; i++) {
        try { fs.unlinkSync(entries[i].full); } catch (_) {}
      }
    } catch (_) {}
  }
}

module.exports = {
  ArtifactCache,
  computeFilesHash,
  CACHE_SCHEMA_VERSION
};
