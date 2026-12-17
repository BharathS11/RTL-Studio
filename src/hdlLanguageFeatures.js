'use strict';

const path = require('path');
const vscode = require('vscode');
const { isVhdlFile, isDslxFile, SV_EXTS, VHDL_EXTS } = require('./hdlIndex');
const { detectPypelinecKind } = require('./pipelinecSupport');
const { resolveXlsToolchain, formatDslxWithBinary } = require('./xlsSupport');
const {
  extractNumberLiteralAtPosition,
  resolveStaticSymbolValue,
  formatNumberHoverMarkdown
} = require('./numberHover');

const HDL_SELECTOR = [
  { language: 'systemverilog', scheme: 'file' },
  { language: 'verilog', scheme: 'file' },
  { language: 'vhdl', scheme: 'file' },
  { language: 'pipelinec', scheme: 'file' },
  { language: 'pypeline', scheme: 'file' },
  { language: 'dslx', scheme: 'file' },
  { language: 'c', scheme: 'file' },
  { language: 'python', scheme: 'file' },
  { scheme: 'file', pattern: '**/*.{sv,svh,sva,svp,v,vh,vl,vhd,vhdl,vho,vht,pc,pch,pipelinec,pyp,pypeline,x}' }
];

function getDocKind(doc) {
  if (!doc || !doc.uri || !doc.uri.fsPath) return null;
  const lang = doc.languageId;
  const fsPath = doc.uri.fsPath;
  const ext = path.extname(fsPath).toLowerCase();
  if (lang === 'dslx' || isDslxFile(fsPath)) return 'dslx';
  if (lang === 'vhdl' || VHDL_EXTS.has(ext)) return 'vhdl';
  if (lang === 'systemverilog' || lang === 'verilog' || SV_EXTS.has(ext)) return 'sv';
  if (lang === 'pipelinec') return 'pipelinec';
  if (lang === 'pypeline') return 'pypeline';
  const text = typeof doc.getText === 'function' ? doc.getText() : '';
  return detectPypelinecKind(fsPath, text);
}

function toSymbolKind(kind) {
  switch (kind) {
    case 'module':
    case 'entity':
    case 'program':
      return vscode.SymbolKind.Module;
    case 'interface':
    case 'modport':
    case 'view':
      return vscode.SymbolKind.Interface;
    case 'package':
    case 'package body':
    case 'context':
      return vscode.SymbolKind.Package;
    case 'architecture':
    case 'class':
    case 'component':
      return vscode.SymbolKind.Class;
    case 'function':
      return vscode.SymbolKind.Function;
    case 'task':
    case 'procedure':
    case 'process':
      return vscode.SymbolKind.Method;
    case 'typedef':
      return vscode.SymbolKind.Struct;
    case 'parameter':
    case 'localparam':
    case 'constant':
    case 'macro':
      return vscode.SymbolKind.Constant;
    case 'port':
      return vscode.SymbolKind.Field;
    case 'instance':
      return vscode.SymbolKind.Object;
    default:
      return vscode.SymbolKind.Variable;
  }
}

function toCompletionKind(kind) {
  switch (kind) {
    case 'module':
    case 'entity':
      return vscode.CompletionItemKind.Module;
    case 'interface':
    case 'modport':
    case 'view':
      return vscode.CompletionItemKind.Interface;
    case 'package':
      return vscode.CompletionItemKind.Module;
    case 'class':
      return vscode.CompletionItemKind.Class;
    case 'function':
    case 'task':
    case 'procedure':
      return vscode.CompletionItemKind.Function;
    case 'typedef':
      return vscode.CompletionItemKind.Struct;
    case 'parameter':
    case 'localparam':
    case 'constant':
    case 'macro':
      return vscode.CompletionItemKind.Constant;
    case 'port':
      return vscode.CompletionItemKind.Field;
    default:
      return vscode.CompletionItemKind.Variable;
  }
}

function getWordAndScopeAt(doc, position) {
  const wordRange = doc.getWordRangeAtPosition(position, /`?[A-Za-z_][A-Za-z0-9_$]*/);
  if (!wordRange) return null;
  const word = doc.getText(wordRange);
  const lineText = doc.lineAt(position.line).text;
  const prefixText = lineText.slice(0, wordRange.start.character);

  let scopePrefix = null;
  const mScope = prefixText.match(/([A-Za-z_][A-Za-z0-9_$]*)\s*(?:::|\.)\s*$/);
  if (mScope) scopePrefix = mScope[1];

  return { word, wordRange, scopePrefix };
}

function symToLocation(sym) {
  const start = new vscode.Position(sym.line, Math.max(0, sym.col));
  const end = new vscode.Position(sym.line, Math.max(0, sym.col) + sym.name.length);
  return new vscode.Location(vscode.Uri.file(sym.file), new vscode.Range(start, end));
}

function symToLocationLink(sym, originSelectionRange) {
  const start = new vscode.Position(sym.line, Math.max(0, sym.col));
  const end = new vscode.Position(sym.line, Math.max(0, sym.col) + sym.name.length);
  const selRange = new vscode.Range(start, end);
  const fullRange = new vscode.Range(new vscode.Position(sym.line, 0), new vscode.Position(Math.max(sym.line, sym.endLine || sym.line), end.character));
  return {
    originSelectionRange,
    targetUri: vscode.Uri.file(sym.file),
    targetRange: fullRange,
    targetSelectionRange: selRange
  };
}

/**
 * Build an auto-instantiation snippet for a module or entity.
 */
function buildInstantiationSnippet(sym) {
  if (sym.isVhdl) {
    const lines = [`u_${sym.name} : entity work.${sym.name}`];
    if (sym.ports && sym.ports.length > 0) {
      lines.push('  port map (');
      const maxLen = sym.ports.reduce((m, p) => Math.max(m, p.name.length), 0);
      sym.ports.forEach((p, idx) => {
        const pad = ' '.repeat(Math.max(1, maxLen - p.name.length + 1));
        const comma = idx < sym.ports.length - 1 ? ',' : '';
        lines.push(`    ${p.name}${pad}=> \${${idx + 1}:${p.name}}${comma}`);
      });
      lines.push('  );');
    } else {
      lines.push('  port map (\n    $1\n  );');
    }
    return lines.join('\n');
  }

  // SystemVerilog / Verilog instantiation
  const lines = [];
  if (sym.params && sym.params.length > 0) {
    lines.push(`${sym.name} #(`);
    sym.params.forEach((p, idx) => {
      const comma = idx < sym.params.length - 1 ? ',' : '';
      lines.push(`  .${p} (\${${idx + 1}:${p}})${comma}`);
    });
    lines.push(`) u_${sym.name} (`);
  } else {
    lines.push(`${sym.name} u_${sym.name} (`);
  }
  const offset = (sym.params ? sym.params.length : 0) + 1;
  if (sym.ports && sym.ports.length > 0) {
    const maxLen = sym.ports.reduce((m, p) => Math.max(m, p.name.length), 0);
    sym.ports.forEach((p, idx) => {
      const pad = ' '.repeat(Math.max(1, maxLen - p.name.length + 1));
      const comma = idx < sym.ports.length - 1 ? ',' : '';
      lines.push(`  .${p.name}${pad}(\${${offset + idx}:${p.name}})${comma}`);
    });
  } else {
    lines.push(`  $${offset}`);
  }
  lines.push(');');
  return lines.join('\n');
}

function getLanguageTemplates(docKind) {
  if (docKind === 'dslx') {
    return [
      {
        label: 'dslx_fn',
        detail: 'Google XLS DSLX public hardware function',
        body: 'pub fn ${1:add_one}(x: ${2:u32}) -> ${2:u32} {\n    x + ${2:u32}:${3:1}\n}'
      },
      {
        label: 'dslx_proc',
        detail: 'Google XLS DSLX communicating hardware proc',
        body: 'pub proc ${1:Counter} {\n    out_ch: chan<${2:u32}> out;\n\n    config(out_ch: chan<${2:u32}> out) { (out_ch,) }\n    init { ${2:u32}:0 }\n\n    next(state: ${2:u32}) {\n        let tok = send(join(), out_ch, state);\n        state + ${2:u32}:1\n    }\n}'
      },
      {
        label: 'dslx_test',
        detail: 'Google XLS DSLX #[test] unit test',
        body: '#[test]\nfn test_${1:add_one}() {\n    assert_eq(${1:add_one}(${2:u32}:41), ${2:u32}:42);\n}'
      },
      {
        label: 'dslx_struct',
        detail: 'Google XLS DSLX struct definition',
        body: 'pub struct ${1:Packet} {\n    valid: bool,\n    data: ${2:u32},\n}'
      }
    ];
  }

  if (docKind === 'pipelinec') {
    return [
      {
        label: 'pragma_main_mhz',
        detail: 'PipelineC #pragma MAIN_MHZ top-level hardware function',
        body: '#pragma PART "${1:xc7a35ticsg324-1l}"\n#include "uintN_t.h"\n\n#pragma MAIN_MHZ ${2:top_main} ${3:100.0}\n${4:uint1_t} ${2:top_main}(${5:uint1_t in_sig}) {\n  static ${6:uint32_t} counter = 0;\n  counter += 1;\n  $0\n  return counter == 0;\n}'
      },
      {
        label: 'pragma_part',
        detail: 'PipelineC target FPGA part pragma',
        body: '#pragma PART "${1:xc7a35ticsg324-1l}"'
      },
      {
        label: 'pragma_main',
        detail: 'PipelineC #pragma MAIN entry point',
        body: '#pragma MAIN ${1:app}\nvoid ${1:app}() {\n  $0\n}'
      },
      {
        label: 'wire_read_write',
        detail: 'PipelineC global wire read/write pattern',
        body: '${1:uint32_t} ${2:val};\nWIRE_READ(${1:uint32_t}, ${2:val}, ${3:global_wire});\nWIRE_WRITE(${1:uint32_t}, ${3:global_wire}, ${4:next_val});'
      },
      {
        label: 'valid_ready_pipeline',
        detail: 'PipelineC GLOBAL_VALID_READY_PIPELINE_INST',
        body: 'GLOBAL_VALID_READY_PIPELINE_INST(${1:my_pipe}, ${2:out_t}, ${3:work_fn}, ${4:in_t}, ${5:16})'
      },
      {
        label: 'uintN_t',
        detail: 'PipelineC arbitrary bit-width unsigned integer',
        body: 'uint${1:16}_t ${2:sig}'
      },
      {
        label: 'intN_t',
        detail: 'PipelineC arbitrary bit-width signed integer',
        body: 'int${1:16}_t ${2:sig}'
      }
    ];
  }

  if (docKind === 'pypeline') {
    return [
      {
        label: 'pypeline_main',
        detail: 'Pypeline @MAIN clocked hardware function',
        body: 'from pypeline import *\n\n@MAIN(${1:25.0})\ndef ${2:blink}() -> ${3:uint1_t}:\n    counter: Reg[${4:uint25_t}] = 0\n    counter += 1\n    $0\n    return counter >> 24'
      },
      {
        label: 'pypeline_clk_rst',
        detail: 'Pypeline clock + reset + @MAIN template',
        body: 'from pypeline import *\n\npll_rst: Wire[uint1_t] = make_reset()\nclk = make_clock(${1:25.0}, reset=pll_rst)\n\n@MAIN(clk)\ndef ${2:top_main}() -> ${3:uint1_t}:\n    reg_q: Reg[${4:uint32_t}] = 0\n    reg_q += 1\n    $0\n    return reg_q & 1'
      },
      {
        label: 'pypeline_interface',
        detail: 'Pypeline @interface bundle class',
        body: '@interface\nclass ${1:AxisBus}:\n    valid: Output[uint1_t]\n    ready: Input[uint1_t]\n    data: Output[${2:uint32_t}]'
      },
      {
        label: 'pypeline_pure',
        detail: 'Pypeline @pure combinational helper function',
        body: '@pure\ndef ${1:comb_add}(a: ${2:uint16_t}, b: ${2:uint16_t}) -> ${2:uint16_t}:\n    return a + b'
      },
      {
        label: 'Reg',
        detail: 'Pypeline synchronous register variable',
        body: '${1:state}: Reg[${2:uint32_t}] = ${3:0}'
      },
      {
        label: 'Wire',
        detail: 'Pypeline combinational wire variable',
        body: '${1:sig}: Wire[${2:uint1_t}]'
      }
    ];
  }

  if (docKind === 'vhdl') {
    return [
      {
        label: 'entity',
        detail: 'VHDL Entity + Architecture template',
        body: 'entity ${1:my_module} is\n  port (\n    clk   : in  std_logic;\n    rst_n : in  std_logic;\n    $2\n  );\nend entity ${1:my_module};\n\narchitecture rtl of ${1:my_module} is\nbegin\n  $0\nend architecture rtl;\n'
      },
      {
        label: 'process_sync',
        detail: 'VHDL Synchronous Process (rising_edge)',
        body: '${1:p_reg} : process(${2:clk})\nbegin\n  if rising_edge(${2:clk}) then\n    if ${3:rst_n} = \'0\' then\n      $4\n    else\n      $0\n    end if;\n  end if;\nend process ${1:p_reg};'
      },
      {
        label: 'process_comb',
        detail: 'VHDL-2008 Combinational Process (all)',
        body: '${1:p_comb} : process(all)\nbegin\n  $0\nend process ${1:p_comb};'
      },
      {
        label: 'view_2019',
        detail: 'VHDL-2019 Mode View template',
        body: 'view ${1:axis_m_view} of ${2:axis_rec_t} is\n  ${3:tvalid} : out;\n  ${4:tready} : in;\n  ${5:tdata}  : out;\nend view ${1:axis_m_view};'
      }
    ];
  }

  return [
    {
      label: 'always_ff',
      detail: 'SystemVerilog Synchronous Flip-Flop block',
      body: 'always_ff @(posedge ${1:clk} or negedge ${2:rst_n}) begin\n  if (!${2:rst_n}) begin\n    $3\n  end else begin\n    $0\n  end\nend'
    },
    {
      label: 'always_comb',
      detail: 'SystemVerilog Combinational Logic block',
      body: 'always_comb begin\n  $0\nend'
    },
    {
      label: 'module',
      detail: 'SystemVerilog Module template',
      body: 'module ${1:my_module} #(\n  parameter int ${2:WIDTH} = 32\n) (\n  input  logic             clk,\n  input  logic             rst_n,\n  $3\n);\n\n  $0\n\nendmodule : ${1:my_module}'
    },
    {
      label: 'interface',
      detail: 'SystemVerilog Interface with Modports',
      body: 'interface ${1:my_if} #(\n  parameter int DATA_W = 64\n);\n  logic              valid;\n  logic              ready;\n  logic [DATA_W-1:0] data;\n\n  modport src (output valid, data, input ready);\n  modport snk (input valid, data, output ready);\nendinterface : ${1:my_if}'
    },
    {
      label: 'fsm',
      detail: 'SystemVerilog 2-Process Typedef Enum FSM',
      body: 'typedef enum logic [${1:1}:0] {\n  S_IDLE,\n  S_RUN,\n  S_DONE\n} state_t;\n\nstate_t state_q, state_d;\n\nalways_ff @(posedge ${2:clk} or negedge ${3:rst_n}) begin\n  if (!${3:rst_n}) state_q <= S_IDLE;\n  else            state_q <= state_d;\nend\n\nalways_comb begin\n  state_d = state_q;\n  unique case (state_q)\n    S_IDLE: begin\n      $0\n    end\n    default: state_d = S_IDLE;\n  endcase\nend'
    },
    {
      label: 'assert_prop',
      detail: 'SystemVerilog Concurrent Assertion (SVA)',
      body: 'property p_${1:check};\n  @(posedge ${2:clk}) disable iff (!${3:rst_n})\n  ${4:req} |-> ##1 ${5:ack};\nendproperty\na_${1:check}: assert property (p_${1:check});'
    }
  ];
}

const PIPELINEC_BUILTIN_TYPES = [
  'uint1_t', 'uint2_t', 'uint4_t', 'uint8_t', 'uint12_t', 'uint16_t', 'uint24_t', 'uint32_t', 'uint64_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'float_8_23_t', 'float_11_52_t'
];

const DSLX_BUILTIN_TYPES = [
  'u1', 'u2', 'u4', 'u8', 'u16', 'u32', 'u64', 's8', 's16', 's32', 's64',
  'uN', 'sN', 'bits', 'bool', 'token', 'chan'
];

/**
 * Simple, deterministic indentation formatter for SV/Verilog, VHDL, PipelineC, and DSLX.
 */
function formatHdlDocument(doc, options) {
  const docKind = getDocKind(doc);
  if (!docKind || docKind === 'pypeline') return [];
  const isVhdl = docKind === 'vhdl';
  const isBraceLang = docKind === 'pipelinec' || docKind === 'dslx';
  const tab = options.insertSpaces ? ' '.repeat(options.tabSize) : '\t';
  const lines = doc.getText().split(/\r?\n/);

  if (isBraceLang) {
    let indent = 0;
    const formatted = [];
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) { formatted.push(''); continue; }
      if (trimmed.startsWith('#')) { formatted.push(trimmed); continue; }
      const codeOnly = trimmed.replace(/\/\/.*$/, '');
      if (/^\}/.test(codeOnly)) indent = Math.max(0, indent - 1);
      formatted.push(tab.repeat(indent) + trimmed);
      const opens = (codeOnly.match(/\{/g) || []).length;
      const closes = (codeOnly.match(/\}/g) || []).length;
      const net = opens - (codeOnly.startsWith('}') ? closes - 1 : closes);
      indent = Math.max(0, indent + net);
    }
    const fullRange = new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end);
    return [vscode.TextEdit.replace(fullRange, formatted.join('\n'))];
  }

  let indent = 0;
  const formatted = [];

  const incRe = isVhdl
    ? /^\s*(?:entity|architecture|package|component|configuration|process|function|procedure|record|view|protected|if|elsif|else|case|for|while|loop|generate|block|begin)\b/i
    : /^\s*(?:(?:module|macromodule|interface|package|program|class|function|task|case|casex|casez|unique\s+case|priority\s+case|generate|fork|clocking|covergroup|property|sequence|checker|specify)\b|.*\bbegin\b)/;
  const decRe = isVhdl
    ? /^\s*(?:end|elsif|else|begin)\b/i
    : /^\s*(?:end|endmodule|endinterface|endpackage|endprogram|endclass|endfunction|endtask|endcase|endgenerate|join|join_any|join_none|endclocking|endgroup|endproperty|endsequence|endchecker|endspecify|\})\b/;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      formatted.push('');
      continue;
    }

    const codeOnly = isVhdl
      ? trimmed.replace(/--.*$/, '')
      : trimmed.replace(/\/\/.*$/, '');

    if (decRe.test(codeOnly) || (/^\)/.test(codeOnly) && indent > 0)) {
      indent = Math.max(0, indent - 1);
    }

    formatted.push(tab.repeat(indent) + trimmed);

    const opensParen = (codeOnly.match(/\(/g) || []).length > (codeOnly.match(/\)/g) || []).length;
    const isSingleLineBlock = isVhdl
      ? /\bend\b/i.test(codeOnly)
      : /\bbegin\b.*\bend\b/.test(codeOnly);

    if ((!isSingleLineBlock && incRe.test(codeOnly)) || opensParen) {
      indent++;
    }
  }

  const fullRange = new vscode.Range(
    new vscode.Position(0, 0),
    doc.lineAt(doc.lineCount - 1).range.end
  );
  return [vscode.TextEdit.replace(fullRange, formatted.join('\n'))];
}

function lspRangeToVscode(r) {
  if (!r || !r.start || !r.end) return new vscode.Range(0, 0, 0, 0);
  return new vscode.Range(
    new vscode.Position(Math.max(0, r.start.line || 0), Math.max(0, r.start.character || 0)),
    new vscode.Position(Math.max(0, r.end.line || 0), Math.max(0, r.end.character || 0))
  );
}

function lspLocationsToVscode(result) {
  if (!result) return [];
  const arr = Array.isArray(result) ? result : [result];
  const out = [];
  for (const item of arr) {
    if (!item) continue;
    if (item.targetUri && item.targetRange) {
      out.push({
        originSelectionRange: item.originSelectionRange ? lspRangeToVscode(item.originSelectionRange) : undefined,
        targetUri: vscode.Uri.parse(item.targetUri),
        targetRange: lspRangeToVscode(item.targetRange),
        targetSelectionRange: lspRangeToVscode(item.targetSelectionRange || item.targetRange)
      });
    } else if (item.uri && item.range) {
      out.push(new vscode.Location(vscode.Uri.parse(item.uri), lspRangeToVscode(item.range)));
    }
  }
  return out;
}

function lspSymbolKindToVscode(kind) {
  // LSP SymbolKind is 1-based; VS Code SymbolKind is 0-based.
  if (typeof kind === 'number' && kind >= 1 && kind <= 26) return kind - 1;
  return vscode.SymbolKind.Variable;
}

function lspDocSymbolToVscode(sym) {
  const range = lspRangeToVscode(sym.range || (sym.location && sym.location.range));
  const selRange = lspRangeToVscode(sym.selectionRange || sym.range || (sym.location && sym.location.range));
  const ds = new vscode.DocumentSymbol(
    sym.name || '',
    sym.detail || '',
    lspSymbolKindToVscode(sym.kind),
    range,
    selRange
  );
  if (Array.isArray(sym.children) && sym.children.length > 0) {
    ds.children = sym.children.map(lspDocSymbolToVscode);
  }
  return ds;
}

function lspHoverToMarkdown(hoverResult) {
  if (!hoverResult || !hoverResult.contents) return null;
  const c = hoverResult.contents;
  const parts = [];
  const pushVal = (v) => {
    if (!v) return;
    if (typeof v === 'string') parts.push(v);
    else if (typeof v.value === 'string') {
      if (v.language) parts.push('```' + v.language + '\n' + v.value + '\n```');
      else parts.push(v.value);
    }
  };
  if (Array.isArray(c)) c.forEach(pushVal);
  else pushVal(c);
  if (!parts.length) return null;
  return new vscode.MarkdownString(parts.join('\n\n'));
}

function lspWorkspaceEditToVscode(wsEdit) {
  if (!wsEdit) return null;
  const edit = new vscode.WorkspaceEdit();
  let count = 0;
  if (wsEdit.changes && typeof wsEdit.changes === 'object') {
    for (const [uriStr, edits] of Object.entries(wsEdit.changes)) {
      const uri = vscode.Uri.parse(uriStr);
      for (const e of edits || []) {
        if (!e || !e.range) continue;
        edit.replace(uri, lspRangeToVscode(e.range), e.newText || '');
        count++;
      }
    }
  }
  if (Array.isArray(wsEdit.documentChanges)) {
    for (const dc of wsEdit.documentChanges) {
      if (!dc || !dc.textDocument || !dc.textDocument.uri || !Array.isArray(dc.edits)) continue;
      const uri = vscode.Uri.parse(dc.textDocument.uri);
      for (const e of dc.edits) {
        if (!e || !e.range) continue;
        edit.replace(uri, lspRangeToVscode(e.range), e.newText || '');
        count++;
      }
    }
  }
  return count > 0 ? edit : null;
}

function lspTextEditsToVscode(edits) {
  if (!Array.isArray(edits) || edits.length === 0) return [];
  return edits
    .filter(e => e && e.range)
    .map(e => vscode.TextEdit.replace(lspRangeToVscode(e.range), e.newText || ''));
}

/**
 * Register all HDL language providers for VHDL, Verilog, SystemVerilog, PipelineC, Pypeline, and DSLX.
 * When an external LSP (e.g. Google `dslx_ls`, `slang-server`, or `vhdl_ls`) is active and advertises
 * a capability, queries are delegated to the LSP first with transparent fallback to the built-in index.
 */
function registerHdlLanguageFeatures(context, index, options = {}) {
  const subs = [];
  const getLspClient = (doc, capability) => {
    const mgr = typeof options.getLspManager === 'function' ? options.getLspManager() : options.lspManager;
    if (!mgr || !doc || !doc.uri || doc.uri.scheme !== 'file') return null;
    const client = mgr.getClientForLanguage(doc.languageId, doc.uri.fsPath);
    if (!client || (capability && !client.supportsCapability(capability))) return null;
    client.ensureOpen(doc.uri.toString(), doc.languageId, doc.version || 1, doc.getText());
    return client;
  };

  // 1. Go to Definition & Go to Declaration (F12 / Cmd+Click)
  const resolveDefLinks = async (doc, position) => {
    const docKind = getDocKind(doc);
    if (!docKind) return null;
    const lsp = getLspClient(doc, 'definitionProvider');
    if (lsp) {
      try {
        const res = await lsp.definition(doc.uri.toString(), position.line, position.character);
        const locs = lspLocationsToVscode(res);
        if (locs.length > 0) return locs;
      } catch (_) {}
    }
    index.ensureProjectIndexed(doc.uri.fsPath);
    const info = getWordAndScopeAt(doc, position);
    if (!info) return null;
    const defs = index.findDefinitions(info.word, {
      currentFile: doc.uri.fsPath,
      scopePrefix: info.scopePrefix,
      isVhdl: docKind === 'vhdl'
    });
    if (!defs.length) return null;
    return defs.slice(0, 5).map(d => symToLocationLink(d, info.wordRange));
  };
  subs.push(vscode.languages.registerDefinitionProvider(HDL_SELECTOR, {
    provideDefinition: resolveDefLinks
  }));
  subs.push(vscode.languages.registerDeclarationProvider(HDL_SELECTOR, {
    provideDeclaration: resolveDefLinks
  }));

  // 2. Go to Implementation (VHDL entity -> architecture, SV instance -> module)
  subs.push(vscode.languages.registerImplementationProvider(HDL_SELECTOR, {
    provideImplementation(doc, position) {
      const docKind = getDocKind(doc);
      if (!docKind) return null;
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return null;
      const isVhdl = docKind === 'vhdl';
      const word = info.word;
      const all = index.getAllSymbols();

      if (isVhdl) {
        const archs = all.filter(
          s => s.kind === 'architecture' && s.entityName && s.entityName.toLowerCase() === word.toLowerCase()
        );
        if (archs.length) return archs.map(symToLocation);
      }

      // SV/Verilog/PipelineC/Pypeline: if on an instance name, jump to its target module/function definition
      const localInst = index.getFileSymbols(doc.uri.fsPath).find(
        s => s.kind === 'instance' && s.name === word && s.targetType
      );
      const targetName = localInst ? localInst.targetType : word;
      const mods = all.filter(
        s => (s.kind === 'module' || s.kind === 'interface' || s.kind === 'entity' || ((docKind === 'pipelinec' || docKind === 'pypeline') && s.kind === 'function')) &&
          (isVhdl ? s.name.toLowerCase() === targetName.toLowerCase() : s.name === targetName)
      );
      return mods.length ? mods.map(symToLocation) : null;
    }
  }));

  // 3. Find All References (Shift+F12)
  subs.push(vscode.languages.registerReferenceProvider(HDL_SELECTOR, {
    async provideReferences(doc, position, refContext) {
      const docKind = getDocKind(doc);
      if (!docKind) return [];
      const lsp = getLspClient(doc, 'referencesProvider');
      if (lsp) {
        try {
          const res = await lsp.references(
            doc.uri.toString(),
            position.line,
            position.character,
            refContext ? Boolean(refContext.includeDeclaration) : true
          );
          const locs = lspLocationsToVscode(res);
          if (locs.length > 0) return locs;
        } catch (_) {}
      }
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return [];
      const refs = index.findReferences(info.word, { isVhdl: docKind === 'vhdl' });
      return refs.map(r => new vscode.Location(
        vscode.Uri.file(r.file),
        new vscode.Range(r.line, r.startCol, r.line, r.endCol)
      ));
    }
  }));

  // 4. Hover Information (static number base conversion + external LSP hover + built-in index fallback)
  subs.push(vscode.languages.registerHoverProvider(HDL_SELECTOR, {
    async provideHover(doc, position) {
      const docKind = getDocKind(doc);
      if (!docKind) return null;
      index.ensureProjectIndexed(doc.uri.fsPath);

      // 1. Static numeric literal hover (Hex / Decimal / Unsigned / Octal / Binary)
      const lineText = doc.lineAt(position.line).text;
      const lit = extractNumberLiteralAtPosition(lineText, position.character);
      if (lit) {
        const md = new vscode.MarkdownString(formatNumberHoverMarkdown(lit.parsed));
        const range = new vscode.Range(
          new vscode.Position(position.line, lit.startCol),
          new vscode.Position(position.line, lit.endCol)
        );
        return new vscode.Hover(md, range);
      }

      const info = getWordAndScopeAt(doc, position);
      const isVhdl = docKind === 'vhdl';
      const defs = info ? index.findDefinitions(info.word, {
        currentFile: doc.uri.fsPath,
        scopePrefix: info.scopePrefix,
        isVhdl
      }) : [];

      const lsp = getLspClient(doc, 'hoverProvider');
      if (lsp) {
        try {
          const lspHover = await lsp.hover(doc.uri.toString(), position.line, position.character);
          const md = lspHoverToMarkdown(lspHover);
          if (md) {
            if (defs.length > 0) {
              const staticVal = resolveStaticSymbolValue(defs[0], index, { currentFile: doc.uri.fsPath, isVhdl });
              if (staticVal) {
                md.appendMarkdown('\n\n' + formatNumberHoverMarkdown(staticVal, { heading: '**Static Value**' }));
              }
            }
            return new vscode.Hover(md, lspHover.range ? lspRangeToVscode(lspHover.range) : (info && info.wordRange));
          }
        } catch (_) {}
      }

      if (!info || !defs.length) return null;

      const d = defs[0];
      const langId = d.isDslx ? 'dslx' : d.isPipelinec ? 'c' : d.isPypeline ? 'python' : d.isVhdl ? 'vhdl' : 'systemverilog';
      const md = new vscode.MarkdownString();
      md.appendCodeblock(d.detail || `${d.kind} ${d.name}`, langId);
      const rel = vscode.workspace.asRelativePath(d.file);
      const meta = [`**${d.isDslx ? 'DSLX ' : d.isPipelinec ? 'PipelineC ' : d.isPypeline ? 'Pypeline ' : ''}${d.kind}**`];
      if (d.clockMhz) meta.push(`\`${d.clockMhz} MHz\``);
      if (d.container) meta.push(`in \`${d.container}\``);
      meta.push(`\`${rel}:${d.line + 1}\``);
      md.appendMarkdown(meta.join(' · '));

      // 2. Append static numeric base conversions for parameters / generics / constants / macros
      const staticVal = resolveStaticSymbolValue(d, index, { currentFile: doc.uri.fsPath, isVhdl });
      if (staticVal) {
        md.appendMarkdown('\n\n' + formatNumberHoverMarkdown(staticVal, { heading: '**Static Value**' }));
      }

      if (d.doc) {
        md.appendMarkdown('\n\n' + d.doc);
      }
      return new vscode.Hover(md, info.wordRange);
    }
  }));

  // 5. Document Outline (Cmd+Shift+O)
  subs.push(vscode.languages.registerDocumentSymbolProvider(HDL_SELECTOR, {
    async provideDocumentSymbols(doc) {
      const docKind = getDocKind(doc);
      if (!docKind) return [];
      const lsp = getLspClient(doc, 'documentSymbolProvider');
      if (lsp) {
        try {
          const res = await lsp.documentSymbol(doc.uri.toString());
          if (Array.isArray(res) && res.length > 0) {
            return res.map(lspDocSymbolToVscode);
          }
        } catch (_) {}
      }
      index.ensureProjectIndexed(doc.uri.fsPath);
      const syms = index.getFileSymbols(doc.uri.fsPath);
      const topLevel = [];
      const containerMap = new Map();
      const maxLine = Math.max(0, doc.lineCount - 1);

      const makeDocSym = (s) => {
        const startLine = Math.max(0, Math.min(maxLine, s.line));
        const endLine = Math.max(startLine, Math.min(maxLine, s.endLine || startLine));
        const startLineLen = doc.lineAt(startLine).text.length;
        const endLineLen = doc.lineAt(endLine).text.length;
        const selStartCol = Math.max(0, Math.min(startLineLen, s.col || 0));
        const selEndCol = Math.max(selStartCol, Math.min(startLineLen, selStartCol + s.name.length));
        const range = new vscode.Range(
          new vscode.Position(startLine, 0),
          new vscode.Position(endLine, endLineLen)
        );
        const selRange = new vscode.Range(
          new vscode.Position(startLine, selStartCol),
          new vscode.Position(startLine, selEndCol)
        );
        return new vscode.DocumentSymbol(s.name, s.detail || s.kind, toSymbolKind(s.kind), range, selRange);
      };

      for (const s of syms) {
        const ds = makeDocSym(s);
        if (!s.container) {
          topLevel.push(ds);
          containerMap.set(s.name, ds);
        } else if (containerMap.has(s.container)) {
          containerMap.get(s.container).children.push(ds);
        } else {
          topLevel.push(ds);
        }
      }
      return topLevel;
    }
  }));

  // 6. Workspace Symbol Search (Cmd+T / Open Design Unit)
  subs.push(vscode.languages.registerWorkspaceSymbolProvider({
    provideWorkspaceSymbols(query) {
      const q = (query || '').trim().toLowerCase();
      const all = index.getAllSymbols();
      const out = [];
      for (const s of all) {
        if (q && !s.name.toLowerCase().includes(q) && !s.kind.toLowerCase().includes(q)) continue;
        out.push(new vscode.SymbolInformation(
          s.name,
          toSymbolKind(s.kind),
          s.container || path.basename(s.file),
          symToLocation(s)
        ));
        if (out.length >= 200) break;
      }
      return out;
    }
  }));

  // 7. Semantic Occurrence Highlighting (same file)
  subs.push(vscode.languages.registerDocumentHighlightProvider(HDL_SELECTOR, {
    async provideDocumentHighlights(doc, position) {
      const docKind = getDocKind(doc);
      if (!docKind) return [];
      const lsp = getLspClient(doc, 'documentHighlightProvider');
      if (lsp) {
        try {
          const res = await lsp.documentHighlight(doc.uri.toString(), position.line, position.character);
          if (Array.isArray(res) && res.length > 0) {
            return res.map(h => new vscode.DocumentHighlight(
              lspRangeToVscode(h.range),
              h.kind === 3 ? vscode.DocumentHighlightKind.Write : h.kind === 2 ? vscode.DocumentHighlightKind.Read : vscode.DocumentHighlightKind.Text
            ));
          }
        } catch (_) {}
      }
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return [];
      const refs = index.findReferences(info.word, {
        isVhdl: docKind === 'vhdl',
        onlyFile: doc.uri.fsPath
      });
      return refs.map(r => new vscode.DocumentHighlight(
        new vscode.Range(r.line, r.startCol, r.line, r.endCol),
        vscode.DocumentHighlightKind.Text
      ));
    }
  }));

  // 8. Rename Refactoring (F2)
  subs.push(vscode.languages.registerRenameProvider(HDL_SELECTOR, {
    prepareRename(doc, position) {
      if (!getDocKind(doc)) throw new Error('Place cursor on an HDL identifier to rename.');
      const info = getWordAndScopeAt(doc, position);
      if (!info) throw new Error('Place cursor on an HDL identifier to rename.');
      return info.wordRange;
    },
    async provideRenameEdits(doc, position, newName) {
      const docKind = getDocKind(doc);
      if (!docKind) return null;
      const lsp = getLspClient(doc, 'renameProvider');
      if (lsp) {
        try {
          const res = await lsp.rename(doc.uri.toString(), position.line, position.character, newName);
          const edit = lspWorkspaceEditToVscode(res);
          if (edit) return edit;
        } catch (_) {}
      }
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return null;
      const isVhdl = docKind === 'vhdl';
      const defs = index.findDefinitions(info.word, { currentFile: doc.uri.fsPath, isVhdl });
      const isLocalOnly = defs.length > 0 && defs[0].file === path.resolve(doc.uri.fsPath) &&
        (defs[0].kind === 'signal' || defs[0].kind === 'localparam' || defs[0].kind === 'process');

      const refs = index.findReferences(info.word, {
        isVhdl,
        onlyFile: isLocalOnly ? doc.uri.fsPath : undefined
      });

      const edit = new vscode.WorkspaceEdit();
      for (const r of refs) {
        edit.replace(
          vscode.Uri.file(r.file),
          new vscode.Range(r.line, r.startCol, r.line, r.endCol),
          newName
        );
      }
      return edit;
    }
  }));

  // 9. Context-Aware IntelliSense Autocomplete + Auto-Instantiation Snippets + Templates
  subs.push(vscode.languages.registerCompletionItemProvider(HDL_SELECTOR, {
    provideCompletionItems(doc, position) {
      const docKind = getDocKind(doc);
      if (!docKind) return [];
      index.ensureProjectIndexed(doc.uri.fsPath);
      const items = [];
      const seen = new Set();

      // Add language templates
      for (const tpl of getLanguageTemplates(docKind)) {
        const ci = new vscode.CompletionItem(tpl.label, vscode.CompletionItemKind.Snippet);
        ci.detail = tpl.detail;
        ci.insertText = new vscode.SnippetString(tpl.body);
        items.push(ci);
      }

      // Add PipelineC / Pypeline / DSLX hardware bit-width types
      if (docKind === 'pipelinec' || docKind === 'pypeline') {
        for (const t of PIPELINEC_BUILTIN_TYPES) {
          const ci = new vscode.CompletionItem(t, vscode.CompletionItemKind.TypeParameter);
          ci.detail = `${docKind === 'pipelinec' ? 'PipelineC' : 'Pypeline'} hardware bit-width type`;
          items.push(ci);
        }
      } else if (docKind === 'dslx') {
        for (const t of DSLX_BUILTIN_TYPES) {
          const ci = new vscode.CompletionItem(t, vscode.CompletionItemKind.TypeParameter);
          ci.detail = 'Google XLS DSLX built-in type';
          items.push(ci);
        }
      }

      // Add indexed project symbols + auto-instantiation snippets for modules/entities
      for (const s of index.getAllSymbols()) {
        const symKind = s.isDslx ? 'dslx' : s.isPipelinec ? 'pipelinec' : s.isPypeline ? 'pypeline' : s.isVhdl ? 'vhdl' : 'sv';
        if (symKind !== docKind) continue;
        const key = `${s.kind}:${s.name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const ci = new vscode.CompletionItem(s.name, toCompletionKind(s.kind));
        ci.detail = `${s.kind}${s.container ? ' in ' + s.container : ''} — ${path.basename(s.file)}`;
        if (s.doc) ci.documentation = new vscode.MarkdownString(s.doc);
        items.push(ci);

        if ((docKind === 'sv' || docKind === 'vhdl') && (s.kind === 'module' || s.kind === 'entity') && s.ports && s.ports.length > 0) {
          const instItem = new vscode.CompletionItem(`${s.name} (instantiate)`, vscode.CompletionItemKind.Snippet);
          instItem.detail = `Instantiate ${s.name} with ${s.ports.length} ports`;
          instItem.insertText = new vscode.SnippetString(buildInstantiationSnippet(s));
          items.push(instItem);
        }
      }

      return items;
    }
  }, '.', ':', '`', '#', '@'));

  // 10. Signature Help (tasks, functions, procedures)
  subs.push(vscode.languages.registerSignatureHelpProvider(HDL_SELECTOR, {
    provideSignatureHelp(doc, position) {
      const docKind = getDocKind(doc);
      if (!docKind) return null;
      const prefix = doc.lineAt(position.line).text.slice(0, position.character);
      const m = prefix.match(/([A-Za-z_][A-Za-z0-9_$]*)\s*\([^()]*$/);
      if (!m) return null;
      const fnName = m[1];
      const defs = index.findDefinitions(fnName, {
        currentFile: doc.uri.fsPath,
        isVhdl: docKind === 'vhdl'
      }).filter(d => d.kind === 'function' || d.kind === 'task' || d.kind === 'procedure' || d.kind === 'module');
      if (!defs.length) return null;

      const help = new vscode.SignatureHelp();
      const sig = new vscode.SignatureInformation(defs[0].detail || `${defs[0].kind} ${defs[0].name}`);
      if (defs[0].doc) sig.documentation = new vscode.MarkdownString(defs[0].doc);
      help.signatures = [sig];
      help.activeSignature = 0;
      return help;
    }
  }, '(', ','));

  // 11. Code Lenses above every module, entity, interface, and PipelineC/Pypeline @MAIN unit
  subs.push(vscode.languages.registerCodeLensProvider(HDL_SELECTOR, {
    provideCodeLenses(doc) {
      const docKind = getDocKind(doc);
      if (!docKind) return [];
      const cfg = vscode.workspace.getConfiguration('rtlStudio');
      if (cfg.get('showCodeLenses', true) === false) return [];
      index.ensureProjectIndexed(doc.uri.fsPath);
      const syms = index.getFileSymbols(doc.uri.fsPath);
      const lenses = [];
      for (const s of syms) {
        if (s.kind !== 'module' && s.kind !== 'entity' && s.kind !== 'interface') continue;
        const range = new vscode.Range(s.line, 0, s.line, 0);
        if (s.isDslx) {
          if (s.isDslxTest) {
            lenses.push(new vscode.CodeLens(range, {
              title: '$(beaker) Run Test (Interpreter)',
              command: 'rtlStudio.xlsTestInterpreter',
              arguments: [doc.uri, s.name, true]
            }));
          } else {
            lenses.push(new vscode.CodeLens(range, {
              title: '$(rocket) Run Full XLS Flow',
              command: 'rtlStudio.xlsFullFlow',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(tools) Synthesize SV',
              command: 'rtlStudio.xlsSynthesize',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(pulse) Sim + Waveform',
              command: 'rtlStudio.xlsSimulateWaveform',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(circuit-board) Open Schematic',
              command: 'rtlStudio.xlsOpenSchematic',
              arguments: [doc.uri, s.name]
            }));
          }
        } else if (s.isPipelinec || s.isPypeline) {
          if (s.kind === 'module') {
            lenses.push(new vscode.CodeLens(range, {
              title: '$(play) Simulate',
              command: 'rtlStudio.pipelinecSimulate',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(pulse) Sim + Waveform',
              command: 'rtlStudio.pipelinecSimulateWaveform',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(tools) Compile HDL',
              command: 'rtlStudio.pipelinecCompile',
              arguments: [doc.uri, s.name]
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: '$(circuit-board) Open Schematic',
              command: 'rtlStudio.pipelinecOpenSchematic',
              arguments: [doc.uri, s.name]
            }));
          }
        } else if (s.kind === 'module' || s.kind === 'entity') {
          lenses.push(new vscode.CodeLens(range, {
            title: '$(circuit-board) Open Schematic',
            command: 'rtlSchematic.openDiagram',
            arguments: [doc.uri]
          }));
        }
        const refs = index.findReferences(s.name, { isVhdl: s.isVhdl });
        const refCount = Math.max(0, refs.length - 1);
        lenses.push(new vscode.CodeLens(range, {
          title: `${refCount} reference${refCount === 1 ? '' : 's'}`,
          command: 'editor.action.showReferences',
          arguments: [
            doc.uri,
            new vscode.Position(s.line, Math.max(0, s.col)),
            refs.map(r => new vscode.Location(
              vscode.Uri.file(r.file),
              new vscode.Range(r.line, r.startCol, r.line, r.endCol)
            ))
          ]
        }));
      }
      return lenses;
    }
  }));

  // 12. Structural Code Folding
  subs.push(vscode.languages.registerFoldingRangeProvider(HDL_SELECTOR, {
    provideFoldingRanges(doc) {
      const docKind = getDocKind(doc);
      if (!docKind || docKind === 'pypeline') return [];
      const isVhdl = docKind === 'vhdl';
      const isBraceLang = docKind === 'pipelinec' || docKind === 'dslx';
      const ranges = [];
      const stack = [];
      const openRe = isBraceLang
        ? /\{/
        : isVhdl
          ? /^\s*(?:entity|architecture|package|process|function|procedure|if|case|for|while|generate)\b/i
          : /\b(?:module|interface|package|class|function|task|begin|case|casex|casez|generate|fork|property|sequence|covergroup)\b/;
      const closeRe = isBraceLang
        ? /\}/
        : isVhdl
          ? /^\s*end\b/i
          : /\b(?:endmodule|endinterface|endpackage|endclass|endfunction|endtask|end|endcase|endgenerate|join|join_any|join_none|endproperty|endsequence|endgroup)\b/;

      for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text.replace(isVhdl ? /--.*$/ : /\/\/.*$/, '');
        const hasOpen = openRe.test(text);
        const hasClose = closeRe.test(text);
        if (hasOpen && !hasClose) {
          stack.push(i);
        } else if (hasClose && !hasOpen && stack.length > 0) {
          const start = stack.pop();
          if (i > start) ranges.push(new vscode.FoldingRange(start, i));
        }
      }
      return ranges;
    }
  }));

  // 13. Document Formatting (delegates to dslx_ls or dslx_fmt when available for .x files)
  subs.push(vscode.languages.registerDocumentFormattingEditProvider(HDL_SELECTOR, {
    async provideDocumentFormattingEdits(doc, fmtOptions) {
      const docKind = getDocKind(doc);
      if (docKind === 'dslx') {
        const lsp = getLspClient(doc, 'documentFormattingProvider');
        if (lsp) {
          try {
            const res = await lsp.formatting(doc.uri.toString(), fmtOptions);
            const edits = lspTextEditsToVscode(res);
            if (edits.length > 0) return edits;
          } catch (_) {}
        }
        const cfg = vscode.workspace.getConfiguration('rtlStudio');
        const tc = resolveXlsToolchain(cfg.get('xlsPath', ''));
        if (tc.dslxFmt) {
          const formatted = await formatDslxWithBinary(tc.dslxFmt, doc.getText(), path.dirname(doc.uri.fsPath));
          if (formatted && formatted !== doc.getText()) {
            const fullRange = new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end);
            return [vscode.TextEdit.replace(fullRange, formatted)];
          }
        }
      }
      return formatHdlDocument(doc, fmtOptions);
    }
  }));

  // 14. Document Links (e.g. Google dslx_ls clickable `import` links)
  if (typeof vscode.languages.registerDocumentLinkProvider === 'function') {
    subs.push(vscode.languages.registerDocumentLinkProvider(HDL_SELECTOR, {
      async provideDocumentLinks(doc) {
        const lsp = getLspClient(doc, 'documentLinkProvider');
        if (!lsp) return [];
        try {
          const res = await lsp.documentLink(doc.uri.toString());
          if (!Array.isArray(res)) return [];
          return res
            .filter(l => l && l.range && l.target)
            .map(l => new vscode.DocumentLink(lspRangeToVscode(l.range), vscode.Uri.parse(l.target)));
        } catch (_) {
          return [];
        }
      }
    }));
  }

  // 15. Inlay Hints (e.g. Google dslx_ls inferred DSLX types)
  if (typeof vscode.languages.registerInlayHintsProvider === 'function' && typeof vscode.InlayHint === 'function') {
    subs.push(vscode.languages.registerInlayHintsProvider(HDL_SELECTOR, {
      async provideInlayHints(doc, range) {
        const lsp = getLspClient(doc, 'inlayHintProvider');
        if (!lsp) return [];
        try {
          const lspRange = {
            start: { line: range.start.line, character: range.start.character },
            end: { line: range.end.line, character: range.end.character }
          };
          const res = await lsp.inlayHint(doc.uri.toString(), lspRange);
          if (!Array.isArray(res)) return [];
          return res
            .filter(h => h && h.position && h.label !== undefined)
            .map((h) => {
              const pos = new vscode.Position(Math.max(0, h.position.line || 0), Math.max(0, h.position.character || 0));
              const label = typeof h.label === 'string'
                ? h.label
                : Array.isArray(h.label) ? h.label.map(p => (p && p.value) || '').join('') : String(h.label);
              const kind = h.kind === 1 ? vscode.InlayHintKind.Type : h.kind === 2 ? vscode.InlayHintKind.Parameter : undefined;
              const hint = new vscode.InlayHint(pos, label, kind);
              if (h.paddingLeft) hint.paddingLeft = true;
              if (h.paddingRight) hint.paddingRight = true;
              return hint;
            });
        } catch (_) {
          return [];
        }
      }
    }));
  }

  context.subscriptions.push(...subs);
}

module.exports = { registerHdlLanguageFeatures };
