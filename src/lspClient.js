'use strict';

const { spawn } = require('child_process');
const path = require('path');

/**
 * Minimal zero-dependency LSP 3.17 stdio client for Node.js/CommonJS.
 * Supports Buffer-safe UTF-8 Content-Length framing, normalized Incremental/Full
 * document sync (e.g., slang-server returns "Incremental", vhdl_ls returns 1/Full),
 * circuit-breaker crash handling, and graceful shutdown.
 */
class LspClient {
  constructor(options = {}) {
    this.name = options.name || 'hdl-lsp';
    this.command = options.command;
    this.args = Array.isArray(options.args) ? options.args : [];
    this.cwd = options.cwd || process.cwd();
    this.env = options.env || process.env;
    this.logger = options.logger || null;
    this.onDiagnostics = options.onDiagnostics || (() => {});
    this.onStateChange = options.onStateChange || (() => {});
    this.requestTimeoutMs = options.requestTimeoutMs || 10000;
    this.maxRestartsInWindow = options.maxRestartsInWindow || 3;
    this.restartWindowMs = options.restartWindowMs || 60000;

    this.proc = null;
    this.state = 'stopped'; // stopped | starting | ready | unavailable
    this.serverCapabilities = {};
    this.syncKind = 1; // 1 = Full, 2 = Incremental
    this._seq = 0;
    this._pending = new Map();
    this._openDocs = new Map(); // uri -> version
    this._buf = Buffer.alloc(0);
    this._exitTimestamps = [];
    this._shuttingDown = false;
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange(next, this.name);
  }

  isReady() {
    return this.state === 'ready' && Boolean(this.proc && !this.proc.killed);
  }

  supportsCapability(capName) {
    if (!this.isReady() || !this.serverCapabilities) return false;
    const cap = this.serverCapabilities[capName];
    return Boolean(cap && cap !== false);
  }

  _checkCircuitBreaker() {
    const now = Date.now();
    this._exitTimestamps = this._exitTimestamps.filter(t => now - t < this.restartWindowMs);
    if (this._exitTimestamps.length >= this.maxRestartsInWindow) {
      this._setState('unavailable');
      if (this.logger) {
        this.logger.warn(`[${this.name}] Circuit breaker tripped after ${this._exitTimestamps.length} exits in ${this.restartWindowMs / 1000}s; falling back to built-in index.`);
      }
      return false;
    }
    return true;
  }

  static encodeMessage(msg) {
    const json = JSON.stringify(msg);
    const len = Buffer.byteLength(json, 'utf8');
    return Buffer.from(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8');
  }

  static normalizeSyncKind(capabilities) {
    const sync = capabilities && capabilities.textDocumentSync;
    if (sync === undefined || sync === null) return 1;
    const raw = typeof sync === 'object' ? sync.change : sync;
    if (raw === 2 || String(raw).toLowerCase() === 'incremental') return 2;
    if (raw === 0 || String(raw).toLowerCase() === 'none') return 0;
    return 1;
  }

  async start(rootUri, { workspaceFolders, initCapabilities } = {}) {
    if (this.state === 'ready' || this.state === 'starting') return this.serverCapabilities;
    if (!this._checkCircuitBreaker()) return null;

    this._shuttingDown = false;
    this._openDocs.clear();
    this._setState('starting');

    try {
      this.proc = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      this._setState('unavailable');
      if (this.logger) this.logger.warn(`[${this.name}] Failed to spawn ${this.command}: ${err.message}`);
      return null;
    }

    this.proc.stdout.on('data', (chunk) => this._onStdoutData(chunk));
    this.proc.stderr.on('data', (chunk) => {
      if (this.logger) {
        const text = chunk.toString('utf8').trim();
        if (text) this.logger.info(`[${this.name}] ${text}`);
      }
    });
    this.proc.on('error', (err) => {
      if (this.logger) this.logger.warn(`[${this.name}] Process error: ${err.message}`);
      this._rejectAllPending(err);
      this._openDocs.clear();
      this._setState('unavailable');
    });
    this.proc.on('exit', (code, signal) => {
      this._rejectAllPending(new Error(`LSP ${this.name} exited (code=${code}, signal=${signal})`));
      this.proc = null;
      this._openDocs.clear();
      if (!this._shuttingDown) {
        this._exitTimestamps.push(Date.now());
        if (this._checkCircuitBreaker()) {
          this._setState('stopped');
        }
      } else {
        this._setState('stopped');
      }
    });

    const params = {
      processId: process.pid,
      rootUri: rootUri || null,
      workspaceFolders: workspaceFolders || (rootUri ? [{ uri: rootUri, name: path.basename(this.cwd) }] : null),
      capabilities: initCapabilities || {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: true },
          completion: { completionItem: { snippetSupport: false } },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: {},
          references: {},
          rename: { prepareSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          documentHighlight: {},
          formatting: {},
          documentLink: {},
          inlayHint: {}
        },
        workspace: {
          workspaceFolders: true
        }
      }
    };

    try {
      const result = await this.sendRequest('initialize', params);
      this.serverCapabilities = (result && result.capabilities) || {};
      this.syncKind = LspClient.normalizeSyncKind(this.serverCapabilities);
      this.sendNotification('initialized', {});
      this._setState('ready');
      if (this.logger) {
        this.logger.info(`[${this.name}] Ready (syncKind=${this.syncKind === 2 ? 'Incremental' : 'Full'})`);
      }
      return this.serverCapabilities;
    } catch (err) {
      if (this.logger) this.logger.warn(`[${this.name}] Initialize failed: ${err.message}`);
      await this.stop();
      this._setState('unavailable');
      return null;
    }
  }

  _onStdoutData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (true) {
      const headerEnd = this._buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const headerStr = this._buf.subarray(0, headerEnd).toString('ascii');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        // Skip malformed header chunk cleanly
        this._buf = this._buf.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = parseInt(m[1], 10);
      const totalLen = headerEnd + 4 + contentLength;
      if (this._buf.length < totalLen) break;

      const bodyBuf = this._buf.subarray(headerEnd + 4, totalLen);
      this._buf = this._buf.subarray(totalLen);

      let msg;
      try {
        msg = JSON.parse(bodyBuf.toString('utf8'));
      } catch (_) {
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || `LSP error ${msg.error.code}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
      this.onDiagnostics(msg.params.uri, msg.params.diagnostics || []);
    }
  }

  _rejectAllPending(err) {
    for (const [, p] of this._pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this._pending.clear();
  }

  sendRequest(method, params, timeoutMs = this.requestTimeoutMs) {
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`LSP ${this.name} is not running`));
    }
    const id = ++this._seq;
    const payload = LspClient.encodeMessage({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`LSP ${this.name} request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(payload);
    });
  }

  sendNotification(method, params) {
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) return false;
    this.proc.stdin.write(LspClient.encodeMessage({ jsonrpc: '2.0', method, params }));
    return true;
  }

  isDocumentOpen(uri) {
    return this._openDocs.has(uri);
  }

  didOpen(uri, languageId, version, text) {
    this._openDocs.set(uri, version || 1);
    return this.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId, version: version || 1, text }
    });
  }

  ensureOpen(uri, languageId, version, text) {
    if (this._openDocs.has(uri)) return true;
    return this.didOpen(uri, languageId, version, text);
  }

  didChange(uri, version, fullText, incrementalChanges) {
    this._openDocs.set(uri, version || 1);
    const contentChanges = (this.syncKind === 2 && Array.isArray(incrementalChanges) && incrementalChanges.length > 0)
      ? incrementalChanges
      : [{ text: fullText }];
    return this.sendNotification('textDocument/didChange', {
      textDocument: { uri, version: version || 1 },
      contentChanges
    });
  }

  didSave(uri, text) {
    const params = { textDocument: { uri } };
    if (typeof text === 'string') params.text = text;
    return this.sendNotification('textDocument/didSave', params);
  }

  didClose(uri) {
    this._openDocs.delete(uri);
    return this.sendNotification('textDocument/didClose', {
      textDocument: { uri }
    });
  }

  definition(uri, line, character) {
    return this.sendRequest('textDocument/definition', {
      textDocument: { uri },
      position: { line, character }
    });
  }

  hover(uri, line, character) {
    return this.sendRequest('textDocument/hover', {
      textDocument: { uri },
      position: { line, character }
    });
  }

  documentSymbol(uri) {
    return this.sendRequest('textDocument/documentSymbol', {
      textDocument: { uri }
    });
  }

  documentHighlight(uri, line, character) {
    return this.sendRequest('textDocument/documentHighlight', {
      textDocument: { uri },
      position: { line, character }
    });
  }

  references(uri, line, character, includeDeclaration = true) {
    return this.sendRequest('textDocument/references', {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration }
    });
  }

  rename(uri, line, character, newName) {
    return this.sendRequest('textDocument/rename', {
      textDocument: { uri },
      position: { line, character },
      newName
    });
  }

  formatting(uri, options = { tabSize: 4, insertSpaces: true }) {
    return this.sendRequest('textDocument/formatting', {
      textDocument: { uri },
      options: {
        tabSize: (options && options.tabSize) || 4,
        insertSpaces: options && options.insertSpaces !== undefined ? Boolean(options.insertSpaces) : true
      }
    });
  }

  documentLink(uri) {
    return this.sendRequest('textDocument/documentLink', {
      textDocument: { uri }
    });
  }

  inlayHint(uri, range) {
    return this.sendRequest('textDocument/inlayHint', {
      textDocument: { uri },
      range
    });
  }

  async stop() {
    if (!this.proc) {
      this._openDocs.clear();
      this._setState('stopped');
      return;
    }
    this._shuttingDown = true;
    const proc = this.proc;
    try {
      await this.sendRequest('shutdown', null, 2000);
    } catch (_) {}
    try {
      this.sendNotification('exit', null);
    } catch (_) {}
    await new Promise((resolve) => {
      const killer = setTimeout(() => {
        try { if (!proc.killed) proc.kill('SIGKILL'); } catch (_) {}
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(killer);
        resolve();
      });
    });
    this.proc = null;
    this._buf = Buffer.alloc(0);
    this._openDocs.clear();
    this._setState('stopped');
  }
}

module.exports = { LspClient };
