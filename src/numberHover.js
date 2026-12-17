'use strict';

/**
 * Pure (no `vscode` dependency) number-base conversion and static constant
 * expression evaluator for HDL hover tooltips (SystemVerilog, Verilog, VHDL,
 * PipelineC, and Pypeline).
 */

const STATIC_SYMBOL_KINDS = new Set([
  'parameter', 'localparam', 'generic', 'constant', 'macro', 'enum'
]);

/**
 * Parse a single numeric literal (Verilog/SV, VHDL, C/PipelineC, Python/Pypeline)
 * into `{ value: BigInt, width: number|null, isSigned: boolean, raw: string }`, or `null`.
 */
function parseNumericLiteral(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // 0. Google XLS DSLX typed numeric literal: u32:0xFF, s8:-2, bits[16]:666, uN[12]:0b1010
  let m = s.match(/^(?:([us])(\d+)|([us])N\[(\d+)\]|bits\[(\d+)\]):\s*(.+)$/);
  if (m) {
    const isSigned = m[1] === 's' || m[3] === 's';
    const width = parseInt(m[2] || m[4] || m[5], 10);
    const inner = parseNumericLiteral(m[6]);
    if (!inner || !width || width <= 0) return null;
    let val = inner.value;
    const mask = (1n << BigInt(width)) - 1n;
    if (val >= 0n) {
      const masked = val & mask;
      if (isSigned && (masked & (1n << BigInt(width - 1))) !== 0n) {
        val = masked - (1n << BigInt(width));
      } else {
        val = masked;
      }
    }
    return { value: val, width, isSigned: isSigned || val < 0n, raw: s };
  }

  // 1. Verilog / SystemVerilog sized or unsized based literal: 16'h029A, 8'sb1010_0101, 'd666, 32'shFFFF_FFFF
  m = s.match(/^([+-])?\s*(\d+)?\s*'([sS])?([bBoOdDhH])\s*([0-9a-fA-F_]+)$/);
  if (m) {
    const neg = m[1] === '-';
    const width = m[2] ? parseInt(m[2], 10) : null;
    const isSigned = Boolean(m[3]);
    const baseChar = m[4].toLowerCase();
    const digits = m[5].replace(/_/g, '');
    if (!digits) return null;
    let mag;
    try {
      if (baseChar === 'b') {
        if (!/^[01]+$/.test(digits)) return null;
        mag = BigInt('0b' + digits);
      } else if (baseChar === 'o') {
        if (!/^[0-7]+$/.test(digits)) return null;
        mag = BigInt('0o' + digits);
      } else if (baseChar === 'd') {
        if (!/^[0-9]+$/.test(digits)) return null;
        mag = BigInt(digits);
      } else {
        if (!/^[0-9a-fA-F]+$/.test(digits)) return null;
        mag = BigInt('0x' + digits);
      }
    } catch (_) {
      return null;
    }
    let val = mag;
    if (width && width > 0) {
      const mask = (1n << BigInt(width)) - 1n;
      const masked = mag & mask;
      if (isSigned && (masked & (1n << BigInt(width - 1))) !== 0n) {
        val = masked - (1n << BigInt(width));
      } else {
        val = masked;
      }
    }
    if (neg) val = -val;
    return { value: val, width, isSigned: isSigned || val < 0n, raw: s };
  }

  // 2. VHDL bit-string literal: x"DEAD_BEEF", 16x"FF", b"1010_0101", o"755", sx"FF", ux"FF"
  m = s.match(/^(\d+)?([uUsS])?([bBoOxXdD])"([0-9a-fA-F_]+)"$/);
  if (m) {
    const explicitWidth = m[1] ? parseInt(m[1], 10) : null;
    const isSigned = (m[2] || '').toLowerCase() === 's';
    const baseChar = m[3].toLowerCase();
    const digits = m[4].replace(/_/g, '');
    if (!digits) return null;
    let mag;
    let inferredWidth = explicitWidth;
    try {
      if (baseChar === 'b') {
        if (!/^[01]+$/.test(digits)) return null;
        mag = BigInt('0b' + digits);
        if (!inferredWidth) inferredWidth = digits.length;
      } else if (baseChar === 'o') {
        if (!/^[0-7]+$/.test(digits)) return null;
        mag = BigInt('0o' + digits);
        if (!inferredWidth) inferredWidth = digits.length * 3;
      } else if (baseChar === 'd') {
        if (!/^[0-9]+$/.test(digits)) return null;
        mag = BigInt(digits);
      } else {
        if (!/^[0-9a-fA-F]+$/.test(digits)) return null;
        mag = BigInt('0x' + digits);
        if (!inferredWidth) inferredWidth = digits.length * 4;
      }
    } catch (_) {
      return null;
    }
    let val = mag;
    if (isSigned && inferredWidth && inferredWidth > 0) {
      const bit = 1n << BigInt(inferredWidth - 1);
      if ((mag & bit) !== 0n) val = mag - (1n << BigInt(inferredWidth));
    }
    return { value: val, width: inferredWidth, isSigned: isSigned || val < 0n, raw: s };
  }

  // 3. VHDL based literal: 16#DEAD_BEEF#, 2#1010#, 8#755#, 10#666#
  m = s.match(/^([+-])?(\d+)#([0-9a-fA-F_]+)#$/);
  if (m) {
    const neg = m[1] === '-';
    const base = parseInt(m[2], 10);
    const digits = m[3].replace(/_/g, '');
    if (base < 2 || base > 16 || !digits) return null;
    let val = 0n;
    const bigBase = BigInt(base);
    for (const ch of digits.toLowerCase()) {
      const d = parseInt(ch, 16);
      if (Number.isNaN(d) || d >= base) return null;
      val = val * bigBase + BigInt(d);
    }
    if (neg) val = -val;
    return { value: val, width: null, isSigned: val < 0n, raw: s };
  }

  // 4. Plain VHDL binary string literal: "10100101" (at least 2 bits, strictly 0/1/_)
  m = s.match(/^"([01][01_]+)"$/);
  if (m) {
    const digits = m[1].replace(/_/g, '');
    if (digits.length >= 2 && /^[01]+$/.test(digits)) {
      return { value: BigInt('0b' + digits), width: digits.length, isSigned: false, raw: s };
    }
  }

  // 5. C / PipelineC / Pypeline / Python prefixed integer literals: 0xFF, 0b1010, 0o755 (optional U/L suffix)
  m = s.match(/^([+-])?0([xXbBoO])([0-9a-fA-F_]+)[uUlL]*$/);
  if (m) {
    const neg = m[1] === '-';
    const baseChar = m[2].toLowerCase();
    const digits = m[3].replace(/_/g, '');
    if (!digits) return null;
    let val;
    try {
      if (baseChar === 'x' && /^[0-9a-fA-F]+$/.test(digits)) val = BigInt('0x' + digits);
      else if (baseChar === 'b' && /^[01]+$/.test(digits)) val = BigInt('0b' + digits);
      else if (baseChar === 'o' && /^[0-7]+$/.test(digits)) val = BigInt('0o' + digits);
      else return null;
    } catch (_) {
      return null;
    }
    if (neg) val = -val;
    return { value: val, width: null, isSigned: val < 0n, raw: s };
  }

  // 6. Plain decimal integer: 666, -42, 1_000_000 (optional U/L suffix)
  m = s.match(/^([+-])?(\d[\d_]*)[uUlL]*$/);
  if (m) {
    const neg = m[1] === '-';
    const digits = m[2].replace(/_/g, '');
    try {
      let val = BigInt(digits);
      if (neg) val = -val;
      return { value: val, width: null, isSigned: val < 0n, raw: s };
    } catch (_) {
      return null;
    }
  }

  return null;
}

/**
 * Scan `lineText` for a numeric literal covering 0-based character offset `col`.
 * Returns `{ parsed, startCol, endCol, raw }` or `null`.
 */
function extractNumberLiteralAtPosition(lineText, col) {
  if (!lineText || col < 0 || col > lineText.length) return null;

  // Ordered from most specific (sized/based/prefixed) to plain decimal.
  // Lookbehind / lookahead ensures we never match digits inside identifiers like `rtl_1` or `uint32_t`.
  const tokenRe = /(?<![A-Za-z0-9_$])(?:(?:[us]\d+|[us]N\[\d+\]|bits\[\d+\]):\s*-?(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*)|\d*\s*'[sS]?[bBoOdDhH]\s*[0-9a-fA-F_]+|\d*[uUsS]?[bBoOxXdD]"[0-9a-fA-F_]+"|\d+#[0-9a-fA-F_]+#|"[01][01_]+"|0[xXbBoO][0-9a-fA-F_]+[uUlL]*|\d[\d_]*[uUlL]*)(?![A-Za-z0-9_$])/g;

  let m;
  while ((m = tokenRe.exec(lineText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      // Skip decimals that are part of a floating-point literal like 25.0
      if (/^\d[\d_]*$/.test(m[0])) {
        const before = start > 0 ? lineText[start - 1] : '';
        const after = end < lineText.length ? lineText[end] : '';
        if (before === '.' || after === '.') continue;
      }
      // Include a leading unary minus when not preceded by an operand
      let adjStart = start;
      let raw = m[0];
      if (start > 0 && lineText[start - 1] === '-') {
        const prevNonSpace = lineText.slice(0, start - 1).trimEnd();
        const prevCh = prevNonSpace ? prevNonSpace[prevNonSpace.length - 1] : '';
        if (!prevCh || /[=(,:+\-*/%&|^~<>!?[\s]/.test(prevCh)) {
          adjStart = start - 1;
          raw = '-' + raw;
        }
      }
      const parsed = parseNumericLiteral(raw);
      if (parsed) {
        return { parsed, startCol: adjStart, endCol: end, raw };
      }
    }
  }
  return null;
}

/**
 * Compute `$clog2(n)` for a BigInt `n`.
 */
function bigClog2(n) {
  if (n <= 1n) return 0n;
  let v = n - 1n;
  let bits = 0n;
  while (v > 0n) {
    v >>= 1n;
    bits += 1n;
  }
  return bits;
}

/**
 * Safe recursive-descent BigInt evaluator for static HDL/C/Python constant integer expressions.
 * Supports: literals (SV/VHDL/C/Py), identifiers resolved via `lookupSym(name)`,
 * `$clog2(x)`, parentheses, unary `+`/`-`/`~`, `**`, `*`/`/`/`%`, `+`/`-`, `<<`/`>>`, `&`, `^`, `|`.
 */
function evaluateConstExpr(exprStr, lookupSym = null, depth = 0) {
  if (!exprStr || typeof exprStr !== 'string' || depth > 8) return null;
  const src = exprStr
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, '')
    .replace(/--.*$/gm, '')
    .trim();
  if (!src) return null;

  // Tokenize
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (/\s/.test(src[i])) { i++; continue; }

    // Two-char operators
    const two = src.slice(i, i + 2);
    if (two === '**' || two === '<<' || two === '>>') {
      tokens.push({ type: 'op', val: two });
      i += 2;
      continue;
    }

    // Single-char operators & parens
    if ('+-*/%&|^~()'.includes(src[i])) {
      tokens.push({ type: 'op', val: src[i] });
      i++;
      continue;
    }

    // Numeric literals (SV based, VHDL bit-string/based, C/Py 0x/0b/0o, plain decimal)
    const rest = src.slice(i);
    const numM = rest.match(/^(?:(?:[us]\d+|[us]N\[\d+\]|bits\[\d+\]):\s*-?(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*)|\d*\s*'[sS]?[bBoOdDhH]\s*[0-9a-fA-F_]+|\d*[uUsS]?[bBoOxXdD]"[0-9a-fA-F_]+"|\d+#[0-9a-fA-F_]+#|"[01][01_]+"|0[xXbBoO][0-9a-fA-F_]+[uUlL]*|\d[\d_]*[uUlL]*)/);
    if (numM) {
      // Reject floating point literals like 25.0
      if (/^\d[\d_]*$/.test(numM[0]) && rest[numM[0].length] === '.') return null;
      const parsed = parseNumericLiteral(numM[0]);
      if (!parsed) return null;
      tokens.push({ type: 'num', val: parsed.value, width: parsed.width, isSigned: parsed.isSigned });
      i += numM[0].length;
      continue;
    }

    // Identifiers / system functions ($clog2)
    const idM = rest.match(/^(\$?[A-Za-z_][A-Za-z0-9_$]*)/);
    if (idM) {
      tokens.push({ type: 'id', val: idM[1] });
      i += idM[1].length;
      continue;
    }

    // Unsupported token
    return null;
  }

  if (tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const next = () => tokens[pos++];

  let trackedWidth = null;
  let trackedSigned = false;
  let singleLiteral = tokens.length === 1 && tokens[0].type === 'num';

  const parseExpr = () => parseBitOr();
  const parseBitOr = () => {
    let left = parseBitXor();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && peek().val === '|') {
      next();
      const right = parseBitXor();
      if (right === null) return null;
      left = left | right;
    }
    return left;
  };
  const parseBitXor = () => {
    let left = parseBitAnd();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && peek().val === '^') {
      next();
      const right = parseBitAnd();
      if (right === null) return null;
      left = left ^ right;
    }
    return left;
  };
  const parseBitAnd = () => {
    let left = parseShift();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && peek().val === '&') {
      next();
      const right = parseShift();
      if (right === null) return null;
      left = left & right;
    }
    return left;
  };
  const parseShift = () => {
    let left = parseAddSub();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && (peek().val === '<<' || peek().val === '>>')) {
      const op = next().val;
      const right = parseAddSub();
      if (right === null || right < 0n || right > 256n) return null;
      left = op === '<<' ? (left << right) : (left >> right);
    }
    return left;
  };
  const parseAddSub = () => {
    let left = parseMulDiv();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && (peek().val === '+' || peek().val === '-')) {
      const op = next().val;
      const right = parseMulDiv();
      if (right === null) return null;
      left = op === '+' ? (left + right) : (left - right);
    }
    return left;
  };
  const parseMulDiv = () => {
    let left = parsePow();
    if (left === null) return null;
    while (peek() && peek().type === 'op' && (peek().val === '*' || peek().val === '/' || peek().val === '%')) {
      const op = next().val;
      const right = parsePow();
      if (right === null) return null;
      if ((op === '/' || op === '%') && right === 0n) return null;
      if (op === '*') left = left * right;
      else if (op === '/') left = left / right;
      else left = left % right;
    }
    return left;
  };
  const parsePow = () => {
    let base = parseUnary();
    if (base === null) return null;
    if (peek() && peek().type === 'op' && peek().val === '**') {
      next();
      const exp = parsePow();
      if (exp === null || exp < 0n || exp > 256n) return null;
      base = base ** exp;
    }
    return base;
  };
  const parseUnary = () => {
    if (peek() && peek().type === 'op' && (peek().val === '+' || peek().val === '-' || peek().val === '~')) {
      const op = next().val;
      const val = parseUnary();
      if (val === null) return null;
      if (op === '-') return -val;
      if (op === '~') return ~val;
      return val;
    }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === 'num') {
      next();
      if (singleLiteral) {
        trackedWidth = tok.width;
        trackedSigned = tok.isSigned;
      }
      return tok.val;
    }
    if (tok.type === 'op' && tok.val === '(') {
      next();
      const val = parseExpr();
      if (val === null || !peek() || peek().val !== ')') return null;
      next();
      return val;
    }
    if (tok.type === 'id') {
      next();
      if (tok.val === '$clog2' && peek() && peek().val === '(') {
        next();
        const arg = parseExpr();
        if (arg === null || !peek() || peek().val !== ')') return null;
        next();
        return bigClog2(arg);
      }
      if (typeof lookupSym === 'function') {
        const resolved = lookupSym(tok.val, depth + 1);
        if (resolved && typeof resolved.value === 'bigint') return resolved.value;
      }
      return null;
    }
    return null;
  };

  const result = parseExpr();
  if (result === null || pos !== tokens.length) return null;
  return {
    value: result,
    width: trackedWidth,
    isSigned: trackedSigned || result < 0n,
    raw: src
  };
}

function trimUnbalancedTrailingParens(expr) {
  let s = expr.replace(/[,;\s]+$/, '').trim();
  while (s.endsWith(')')) {
    const opens = (s.match(/\(/g) || []).length;
    const closes = (s.match(/\)/g) || []).length;
    if (closes > opens) {
      s = s.slice(0, -1).replace(/[,;\s]+$/, '').trim();
    } else {
      break;
    }
  }
  return s;
}

/**
 * Extract the static initializer expression string from a symbol's detail line.
 */
function extractInitializerExpr(sym) {
  if (!sym || !sym.detail) return null;
  const detail = String(sym.detail).trim();
  if (!detail) return null;

  // #define NAME <expr> or `define NAME <expr>
  let m = detail.match(/^[#`]\s*define\s+[A-Za-z_][A-Za-z0-9_]*\s+(.+)$/);
  if (m) return trimUnbalancedTrailingParens(m[1]);

  // VHDL generic / constant: `NAME : integer := <expr>`
  m = detail.match(/:=\s*([^;]+)/);
  if (m) return trimUnbalancedTrailingParens(m[1]);

  // SV/Verilog parameter/localparam/enum or Python constant: `... = <expr>`
  const eqIdx = detail.indexOf('=');
  if (eqIdx >= 0) {
    return trimUnbalancedTrailingParens(detail.slice(eqIdx + 1));
  }
  return null;
}

/**
 * Resolve a static parameter, localparam, generic, constant, enum, or macro symbol
 * to its evaluated BigInt value using `hdlIndex`.
 */
function resolveStaticSymbolValue(sym, hdlIndex, { currentFile = '', isVhdl = false } = {}) {
  if (!sym || !STATIC_SYMBOL_KINDS.has(sym.kind)) return null;
  const seen = new Set([sym.name]);

  const lookup = (name, depth) => {
    if (depth > 8 || seen.has(name) || !hdlIndex || typeof hdlIndex.findDefinitions !== 'function') return null;
    seen.add(name);
    try {
      const defs = hdlIndex.findDefinitions(name, { currentFile: sym.file || currentFile, isVhdl: sym.isVhdl || isVhdl });
      if (!defs || !defs.length) return null;
      const rhs = extractInitializerExpr(defs[0]);
      if (!rhs) return null;
      return evaluateConstExpr(rhs, lookup, depth);
    } finally {
      seen.delete(name);
    }
  };

  const rhs = extractInitializerExpr(sym);
  if (!rhs) return null;
  const evaluated = evaluateConstExpr(rhs, lookup, 0);
  if (!evaluated) return null;
  return { ...evaluated, rawExpr: rhs };
}

function groupBinary(binStr) {
  const padLen = Math.ceil(binStr.length / 4) * 4;
  const padded = binStr.padStart(padLen, '0');
  return padded.replace(/(.{4})(?=.)/g, '$1_');
}

function groupHex(hexStr) {
  if (hexStr.length <= 4) return hexStr;
  const rev = hexStr.split('').reverse().join('');
  return rev.replace(/(.{4})(?=.)/g, '$1_').split('').reverse().join('');
}

/**
 * Compute all display formats (Hex, Decimal, Unsigned, Octal, Binary) for a parsed BigInt value.
 */
function formatNumberConversions(parsed) {
  if (!parsed || typeof parsed.value !== 'bigint') return null;
  const val = parsed.value;
  const width = parsed.width && parsed.width > 0 ? parsed.width : null;

  let unsignedVal;
  if (val >= 0n) {
    unsignedVal = val;
  } else if (width) {
    unsignedVal = (1n << BigInt(width)) + val;
  } else {
    // Default to minimum power-of-two container width (32-bit or 64-bit) for two's complement display
    const minBits = val >= -(1n << 31n) ? 32 : 64;
    unsignedVal = (1n << BigInt(minBits)) + val;
  }

  let hexRaw = unsignedVal.toString(16).toUpperCase();
  if (width) {
    const hexDigits = Math.ceil(width / 4);
    hexRaw = hexRaw.padStart(hexDigits, '0');
  }

  let binRaw = unsignedVal.toString(2);
  if (width && binRaw.length < width) {
    binRaw = binRaw.padStart(width, '0');
  }

  const octRaw = unsignedVal.toString(8);

  return {
    hex: `0x${groupHex(hexRaw)}`,
    decimal: val.toString(10),
    unsigned: unsignedVal.toString(10),
    octal: `0o${octRaw}`,
    binary: `0b${groupBinary(binRaw)}`,
    width,
    isSigned: Boolean(parsed.isSigned || val < 0n)
  };
}

/**
 * Build a crisp Markdown conversion table for VS Code Hover popups.
 */
function formatNumberHoverMarkdown(parsed, { heading = '' } = {}) {
  const conv = formatNumberConversions(parsed);
  if (!conv) return '';
  const widthTag = conv.width ? ` (${conv.width}-bit${conv.isSigned ? ' signed' : ' unsigned'})` : '';
  const title = heading || `**Number Value** — \`${parsed.raw}\`${widthTag}`;
  const lines = [
    title,
    '',
    '| Format | Value |',
    '| :--- | :--- |',
    `| **Hex** | \`${conv.hex}\` |`,
    `| **Decimal** | \`${conv.decimal}\` |`,
    `| **Unsigned** | \`${conv.unsigned}\` |`,
    `| **Octal** | \`${conv.octal}\` |`,
    `| **Binary** | \`${conv.binary}\` |`
  ];
  return lines.join('\n');
}

module.exports = {
  STATIC_SYMBOL_KINDS,
  parseNumericLiteral,
  extractNumberLiteralAtPosition,
  evaluateConstExpr,
  extractInitializerExpr,
  resolveStaticSymbolValue,
  formatNumberConversions,
  formatNumberHoverMarkdown
};
