'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { queryWaveformMetadata } = require('./waveformMetadata');

const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const TOOL_DEFINITIONS = [
  {
    name: 'rtl_list_projects',
    description: 'List configured RTL-Studio projects, roots, top modules, and indexed file counts.',
    inputSchema: { type: 'object', additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_get_hierarchy',
    description: 'Return the design instantiation hierarchy tree for the active project or specified top module.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        topModule: { type: 'string' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 16, default: 4 }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_find_definition',
    description: 'Find module, entity, interface, package, port, signal, or parameter definitions in the HDL index.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        projectId: { type: 'string' },
        kind: { type: 'string', enum: ['module', 'port', 'net', 'parameter', 'fsm_state', 'any'], default: 'any' }
      },
      required: ['symbol'],
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_find_references',
    description: 'Find all comment-free references to a symbol across indexed HDL files.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1 },
        file: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 }
      },
      required: ['symbol'],
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_list_symbols',
    description: 'List indexed HDL symbols for a file or module.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        moduleName: { type: 'string' },
        kind: { type: 'string', enum: ['module', 'port', 'signal', 'parameter', 'instance', 'all'], default: 'all' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_lint_project',
    description: 'Trigger a deterministic lint pass on the active project using slang/ghdl and return structured diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        linter: { type: 'string', enum: ['auto', 'slang', 'ghdl', 'verible'], default: 'auto' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_get_diagnostics',
    description: 'Read current live HDL diagnostics without spawning an external compiler.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        severity: { type: 'string', enum: ['all', 'error', 'warning'], default: 'all' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_get_schematic_summary',
    description: 'Return elaborated module ports, subcells, and net counts from RTL-Studio schematic cache/elaboration.',
    inputSchema: {
      type: 'object',
      properties: {
        moduleName: { type: 'string' },
        projectId: { type: 'string' },
        includeNets: { type: 'boolean', default: false },
        maxItems: { type: 'integer', minimum: 1, maximum: 500, default: 100 }
      },
      required: ['moduleName'],
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_get_fsm_summary',
    description: 'Return extracted Finite State Machine states, encodings, and transitions for an HDL file or module.',
    inputSchema: {
      type: 'object',
      properties: {
        moduleName: { type: 'string' },
        file: { type: 'string' },
        fsmName: { type: 'string' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_list_waveforms',
    description: 'List .fst and .vcd waveform dump files belonging to the active project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  },
  {
    name: 'rtl_query_waveform_metadata',
    description: 'Inspect timescale, time range, scopes, and signal hierarchy of a .vcd or .fst file without Python.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        scopeFilter: { type: 'string' },
        signalPattern: { type: 'string' },
        maxSignals: { type: 'integer', minimum: 1, maximum: 1000, default: 200 }
      },
      required: ['path'],
      additionalProperties: false
    },
    annotations: READ_ONLY_ANNOTATIONS
  }
];

function workspaceHash(rootPath) {
  return crypto.createHash('sha256').update(path.resolve(rootPath || process.cwd())).digest('hex').slice(0, 12);
}

function getDiscoveryFilePath(rootPath) {
  return path.join(os.homedir(), '.rtl-studio', `mcp-${workspaceHash(rootPath)}.json`);
}

function isPathInsideRoots(candidatePath, roots = []) {
  if (!roots || roots.length === 0) return false;
  let realCandidate;
  try {
    realCandidate = fs.realpathSync(path.resolve(candidatePath));
  } catch (_) {
    realCandidate = path.resolve(candidatePath);
  }
  return roots.some((root) => {
    if (!root) return false;
    let realRoot;
    try {
      realRoot = fs.realpathSync(path.resolve(root));
    } catch (_) {
      realRoot = path.resolve(root);
    }
    return realCandidate === realRoot || realCandidate.startsWith(realRoot + path.sep);
  });
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Dual-era (2025-11-25 handshake & 2026-07-28 stateless) MCP JSON-RPC 2.0 Router.
 * Works identically over stdio (headless) or Streamable HTTP (live VS Code extension).
 */
class McpRouter {
  constructor(options = {}) {
    this.serverName = options.serverName || 'rtl-studio-mcp';
    this.serverVersion = options.serverVersion || '0.10.0';
    this.workspaceRoots = (options.workspaceRoots || []).map(r => path.resolve(r));
    this.handlers = options.handlers || {};
  }

  _assertConfined(filePath) {
    if (!filePath) throw Object.assign(new Error('File path is required.'), { code: 'INVALID_PATH' });
    const abs = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(this.workspaceRoots[0] || process.cwd(), filePath);
    if (!isPathInsideRoots(abs, this.workspaceRoots)) {
      throw Object.assign(new Error(`Path is outside workspace roots: ${filePath}`), { code: 'FILE_OUTSIDE_WORKSPACE' });
    }
    return abs;
  }

  async _invokeTool(name, args = {}) {
    if (name === 'rtl_query_waveform_metadata') {
      const abs = this._assertConfined(args.path);
      return queryWaveformMetadata(abs, {
        scopeFilter: args.scopeFilter || '',
        signalPattern: args.signalPattern || '',
        maxSignals: args.maxSignals || 200
      });
    }
    const fn = this.handlers[name];
    if (typeof fn !== 'function') {
      throw Object.assign(new Error(`Tool handler not available: ${name}`), { code: 'NOT_IMPLEMENTED' });
    }
    if (args.file) args = { ...args, file: this._assertConfined(args.file) };
    return fn(args);
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: 'Invalid Request' } };
    }

    const isNotification = msg.id === undefined || msg.id === null;
    if (msg.method === 'notifications/initialized') {
      return null; // 202 Accepted over HTTP, no reply over stdio
    }
    if (isNotification) {
      return null;
    }

    const reqProto = (msg.params && msg.params.protocolVersion)
      || (msg.params && msg.params._meta && msg.params._meta['io.modelcontextprotocol/protocolVersion'])
      || DEFAULT_PROTOCOL_VERSION;
    const isV2 = reqProto === '2026-07-28';

    try {
      switch (msg.method) {
        case 'ping':
          return { jsonrpc: '2.0', id: msg.id, result: {} };

        case 'server/discover':
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersions: ['2026-07-28', '2025-11-25'],
              serverInfo: { name: this.serverName, version: this.serverVersion },
              capabilities: {
                tools: { listChanged: true },
                resources: { subscribe: false, listChanged: true }
              }
            }
          };

        case 'initialize': {
          const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(reqProto) ? reqProto : DEFAULT_PROTOCOL_VERSION;
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: negotiated,
              capabilities: {
                tools: { listChanged: true },
                resources: { subscribe: false, listChanged: true }
              },
              serverInfo: { name: this.serverName, version: this.serverVersion }
            }
          };
        }

        case 'tools/list':
          return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOL_DEFINITIONS } };

        case 'tools/call': {
          const params = msg.params || {};
          const toolName = params.name;
          const toolDef = TOOL_DEFINITIONS.find(t => t.name === toolName);
          if (!toolDef) {
            return {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: `Unknown tool: ${toolName}` }
            };
          }
          try {
            const payload = await this._invokeTool(toolName, params.arguments || {});
            const result = {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: false
            };
            if (isV2) result.resultType = 'complete';
            return { jsonrpc: '2.0', id: msg.id, result };
          } catch (err) {
            const errPayload = { errorCode: err.code || 'TOOL_ERROR', message: err.message };
            const result = {
              content: [{ type: 'text', text: JSON.stringify(errPayload) }],
              structuredContent: errPayload,
              isError: true
            };
            if (isV2) result.resultType = 'complete';
            return { jsonrpc: '2.0', id: msg.id, result };
          }
        }

        case 'resources/list': {
          const root = this.workspaceRoots[0] || '';
          const id = workspaceHash(root);
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              resources: [
                { uri: `rtl://project/${id}/manifest`, name: 'Project Manifest', mimeType: 'application/json' },
                { uri: `rtl://diagnostics/${id}`, name: 'Live HDL Diagnostics', mimeType: 'application/json' }
              ]
            }
          };
        }

        case 'resources/read': {
          const uri = (msg.params && msg.params.uri) || '';
          if (uri.includes('/manifest') && typeof this.handlers.rtl_list_projects === 'function') {
            const data = await this.handlers.rtl_list_projects({});
            return { jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] } };
          }
          if (uri.includes('rtl://diagnostics/') && typeof this.handlers.rtl_get_diagnostics === 'function') {
            const data = await this.handlers.rtl_get_diagnostics({});
            return { jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] } };
          }
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown resource: ${uri}` } };
        }

        default:
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } };
    }
  }
}

/**
 * Localhost-only Streamable HTTP server for RTL-Studio MCP (`127.0.0.1`).
 * Enforces Origin/Host checks (DNS rebinding defense) and optional Bearer token auth.
 */
class McpHttpServer {
  constructor(options = {}) {
    this.router = options.router;
    this.port = Number.isInteger(options.port) ? options.port : 0;
    this.requireAuth = options.requireAuth !== undefined ? Boolean(options.requireAuth) : true;
    this.token = options.token || (this.requireAuth ? (process.env.RTL_STUDIO_MCP_TOKEN || crypto.randomBytes(32).toString('hex')) : '');
    this.workspaceRoot = options.workspaceRoot || '';
    this.server = null;
    this.boundPort = 0;
    this.sessions = new Set();
  }

  _isAllowedHost(hostHeader) {
    if (!hostHeader) return true;
    return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader.trim());
  }

  _isAllowedOrigin(originHeader) {
    if (!originHeader) return true;
    return /^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?|vscode-webview:\/\/.+)$/i.test(originHeader.trim());
  }

  async start() {
    if (this.server) return this.getInfo();
    this.server = http.createServer((req, res) => this._handleHttp(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        const addr = this.server.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
        resolve();
      });
    });
    this._writeDiscoveryFile();
    return this.getInfo();
  }

  getInfo() {
    return {
      url: `http://127.0.0.1:${this.boundPort}/mcp`,
      port: this.boundPort,
      token: this.token,
      authRequired: this.requireAuth
    };
  }

  _writeDiscoveryFile() {
    if (!this.workspaceRoot) return;
    try {
      const p = getDiscoveryFilePath(this.workspaceRoot);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const data = {
        pid: process.pid,
        port: this.boundPort,
        url: `http://127.0.0.1:${this.boundPort}/mcp`,
        workspaceRoots: this.router.workspaceRoots,
        authRequired: this.requireAuth,
        token: this.requireAuth ? this.token : undefined
      };
      fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    } catch (_) {}
  }

  _removeDiscoveryFile() {
    if (!this.workspaceRoot) return;
    try {
      const p = getDiscoveryFilePath(this.workspaceRoot);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }

  async _handleHttp(req, res) {
    if (!this._isAllowedHost(req.headers.host) || !this._isAllowedOrigin(req.headers.origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: invalid Host or Origin header' }));
      return;
    }

    if (this.requireAuth) {
      const auth = req.headers.authorization || '';
      const expected = `Bearer ${this.token}`;
      if (!safeTimingEqual(auth, expected)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    const reqUrl = (req.url || '').split('?')[0];
    if (reqUrl !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid) this.sessions.delete(String(sid));
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');

    let body;
    try {
      body = JSON.parse(raw);
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const headerProto = req.headers['mcp-protocol-version'];
    const headerMethod = req.headers['mcp-method'];
    if (headerProto === '2026-07-28' && headerMethod && headerMethod !== body.method) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32020, message: 'HeaderMismatch: Mcp-Method disagrees with body' } }));
      return;
    }

    const reply = await this.router.handleMessage(body);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const headers = { 'Content-Type': 'application/json' };
    if (body.method === 'initialize') {
      const sid = crypto.randomUUID();
      this.sessions.add(sid);
      headers['MCP-Session-Id'] = sid;
      headers['MCP-Protocol-Version'] = reply.result && reply.result.protocolVersion ? reply.result.protocolVersion : DEFAULT_PROTOCOL_VERSION;
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify(reply));
  }

  async stop() {
    this._removeDiscoveryFile();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

module.exports = {
  SUPPORTED_PROTOCOL_VERSIONS,
  DEFAULT_PROTOCOL_VERSION,
  TOOL_DEFINITIONS,
  workspaceHash,
  getDiscoveryFilePath,
  isPathInsideRoots,
  McpRouter,
  McpHttpServer
};
