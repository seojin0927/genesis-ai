/**
 * tokenizer.ts — Lightweight regex-based syntax tokenizer
 * Supports: JS/TS/JSX/TSX · JSON · Python · HTML · CSS · Markdown · plain text
 */

export type TokenType =
  | 'keyword'
  | 'type'
  | 'string'
  | 'template_string'
  | 'comment'
  | 'number'
  | 'boolean'
  | 'null'
  | 'function_call'
  | 'function_def'
  | 'class_name'
  | 'operator'
  | 'punctuation'
  | 'jsx_tag'
  | 'jsx_attr'
  | 'json_key'
  | 'json_value_string'
  | 'json_value_num'
  | 'json_value_bool'
  | 'property'
  | 'selector'
  | 'unit'
  | 'md_heading'
  | 'md_bold'
  | 'md_italic'
  | 'md_code_inline'
  | 'md_link'
  | 'md_blockquote'
  | 'md_list'
  | 'plain';

export interface Token {
  text: string;
  type: TokenType;
}

/* ──────────────────────────────────────────────
   Theme token colour maps
   ────────────────────────────────────────────── */

// Dark theme (inspired by VS Code Dark+)
export const DARK_THEME: Record<TokenType, string> = {
  keyword:          '#569CD6',  // blue
  type:             '#4EC9B0',  // teal
  string:           '#CE9178',  // orange-rust
  template_string:  '#CE9178',
  comment:          '#6A9955',  // green
  number:           '#B5CEA8',  // light green
  boolean:          '#569CD6',  // blue
  null:             '#569CD6',
  function_call:    '#DCDCAA',  // yellow
  function_def:     '#DCDCAA',
  class_name:       '#4EC9B0',  // teal
  operator:         '#D4D4D4',  // light gray
  punctuation:      '#D4D4D4',
  jsx_tag:          '#4EC9B0',  // teal
  jsx_attr:         '#9CDCFE',  // light blue
  json_key:         '#9CDCFE',  // light blue
  json_value_string:'#CE9178',
  json_value_num:   '#B5CEA8',
  json_value_bool:  '#569CD6',
  property:         '#9CDCFE',
  selector:         '#D7BA7D',  // gold
  unit:             '#B5CEA8',
  md_heading:       '#569CD6',
  md_bold:          '#DCDCAA',
  md_italic:        '#CE9178',
  md_code_inline:   '#CE9178',
  md_link:          '#4EC9B0',
  md_blockquote:    '#6A9955',
  md_list:          '#D4D4D4',
  plain:            '#D4D4D4',
};

// Light theme (inspired by VS Code Light+)
export const LIGHT_THEME: Record<TokenType, string> = {
  keyword:          '#0000FF',
  type:             '#267F99',
  string:           '#A31515',
  template_string:  '#A31515',
  comment:          '#008000',
  number:           '#098658',
  boolean:          '#0000FF',
  null:             '#0000FF',
  function_call:    '#795E26',
  function_def:     '#795E26',
  class_name:       '#267F99',
  operator:         '#000000',
  punctuation:      '#000000',
  jsx_tag:          '#800000',
  jsx_attr:         '#E50000',
  json_key:         '#0451A5',
  json_value_string:'#A31515',
  json_value_num:   '#098658',
  json_value_bool:  '#0000FF',
  property:         '#001080',
  selector:         '#800000',
  unit:             '#098658',
  md_heading:       '#0000CC',
  md_bold:          '#000000',
  md_italic:        '#1a1a1a',
  md_code_inline:   '#A31515',
  md_link:          '#267F99',
  md_blockquote:    '#008000',
  md_list:          '#333333',
  plain:            '#000000',
};

/* ──────────────────────────────────────────────
   Helper
   ────────────────────────────────────────────── */
function detectLang(filepath: string): string {
  const ext = filepath.split('.').pop()?.toLowerCase() ?? '';
  if (['js', 'jsx'].includes(ext)) return 'js';
  if (['ts', 'tsx'].includes(ext)) return 'ts';
  if (ext === 'json') return 'json';
  if (ext === 'py') return 'py';
  if (['html', 'htm', 'xml', 'svg'].includes(ext)) return 'html';
  if (['css', 'scss', 'less'].includes(ext)) return 'css';
  if (['md', 'mdx', 'markdown'].includes(ext)) return 'md';
  return 'plain';
}

/* ──────────────────────────────────────────────
   JS / TS tokenizer
   ────────────────────────────────────────────── */
const JS_KEYWORDS = new Set([
  'break','case','catch','class','const','continue','debugger','default',
  'delete','do','else','export','extends','finally','for','from','function',
  'if','import','in','instanceof','let','new','of','return','static','super',
  'switch','this','throw','try','typeof','var','void','while','with','yield',
  'async','await','interface','implements','abstract','enum','declare',
  'namespace','module','type','as','satisfies','override','public','private',
  'protected','readonly',
]);
const JS_BUILTINS = new Set([
  'console','window','document','process','globalThis','Object','Array','String',
  'Number','Boolean','Function','Promise','Map','Set','WeakMap','WeakSet','Error',
  'Math','JSON','Date','RegExp','Symbol','BigInt','Proxy','Reflect','Intl',
  'setTimeout','setInterval','clearTimeout','clearInterval','fetch','URL',
  'addEventListener','removeEventListener','requestAnimationFrame',
  'undefined','null','true','false','NaN','Infinity',
]);

// Combines comment, string, template-string, number, keyword/builtin/ident
const JS_RE = new RegExp(
  [
    // Multiline comments
    /(?<ml_comment>\/\*[\s\S]*?\*\/)/.source,
    // Single-line comment
    /(?<sl_comment>\/\/[^\n]*)/.source,
    // Template literals (simplified – no nested ${} colouring)
    /(?<template_string>`(?:\\`|[^`])*?`)/.source,
    // Double-quoted string
    /(?<string_dq>"(?:\\.|[^"\\])*")/.source,
    // Single-quoted string
    /(?<string_sq>'(?:\\.|[^'\\])*')/.source,
    // JSX tags  <Foo  </Foo  />
    /(?<jsx_tag><\/?\s*[A-Z][A-Za-z0-9.]*|<\/?\s*[a-z][a-z0-9-]*|\/?>)/.source,
    // Numbers (hex / float / int)
    /(?<number>0x[\da-fA-F]+|0b[01]+|0o[0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:n)?)/.source,
    // Identifiers / keywords
    /(?<ident>[A-Za-z_$][\w$]*)/.source,
    // Operators
    /(?<op>[+\-*/%&|^~!=<>?:]+)/.source,
    // Punctuation
    /(?<punct>[{}[\](),;.])/.source,
  ].join('|'),
  'g'
);

function tokenizeJS(code: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  JS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JS_RE.exec(code)) !== null) {
    if (m.index > last) tokens.push({ text: code.slice(last, m.index), type: 'plain' });
    const g = m.groups!;
    let type: TokenType = 'plain';
    const text = m[0];
    if (g.ml_comment !== undefined || g.sl_comment !== undefined) type = 'comment';
    else if (g.template_string !== undefined) type = 'template_string';
    else if (g.string_dq !== undefined || g.string_sq !== undefined) type = 'string';
    else if (g.jsx_tag !== undefined) type = 'jsx_tag';
    else if (g.number !== undefined) type = 'number';
    else if (g.ident !== undefined) {
      if (JS_KEYWORDS.has(text)) type = 'keyword';
      else if (JS_BUILTINS.has(text)) type = 'type';
      else {
        // peek next char for function-call detection
        const next = code[m.index + text.length];
        if (next === '(') type = 'function_call';
        else if (/^[A-Z]/.test(text)) type = 'class_name';
        else type = 'plain';
      }
    }
    else if (g.op !== undefined) type = 'operator';
    else if (g.punct !== undefined) type = 'punctuation';
    tokens.push({ text, type });
    last = m.index + text.length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), type: 'plain' });
  return tokens;
}

/* ──────────────────────────────────────────────
   JSON tokenizer
   ────────────────────────────────────────────── */
const JSON_RE = new RegExp(
  [
    /(?<key>"(?:\\.|[^"\\])*")\s*:/.source,
    /(?<string>"(?:\\.|[^"\\])*")/.source,
    /(?<num>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.source,
    /(?<bool>true|false)/.source,
    /(?<null>null)/.source,
    /(?<punct>[{}\[\],])/.source,
    /(?<colon>:)/.source,
  ].join('|'),
  'g'
);

function tokenizeJSON(code: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  JSON_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSON_RE.exec(code)) !== null) {
    if (m.index > last) tokens.push({ text: code.slice(last, m.index), type: 'plain' });
    const g = m.groups!;
    let type: TokenType = 'plain';
    if (g.key !== undefined) {
      // The match includes the colon - split it
      const keyText = m[0].trimEnd().replace(/:$/, '').trimEnd();
      const rest = m[0].slice(keyText.length);
      tokens.push({ text: keyText, type: 'json_key' });
      if (rest) tokens.push({ text: rest, type: 'punctuation' });
      last = m.index + m[0].length;
      continue;
    } else if (g.string !== undefined) type = 'json_value_string';
    else if (g.num !== undefined) type = 'json_value_num';
    else if (g.bool !== undefined) type = 'json_value_bool';
    else if (g.null !== undefined) type = 'null';
    else if (g.punct !== undefined) type = 'punctuation';
    else if (g.colon !== undefined) type = 'operator';
    tokens.push({ text: m[0], type });
    last = m.index + m[0].length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), type: 'plain' });
  return tokens;
}

/* ──────────────────────────────────────────────
   Python tokenizer
   ────────────────────────────────────────────── */
const PY_KEYWORDS = new Set([
  'False','None','True','and','as','assert','async','await','break','class',
  'continue','def','del','elif','else','except','finally','for','from',
  'global','if','import','in','is','lambda','nonlocal','not','or','pass',
  'raise','return','try','while','with','yield',
]);
const PY_BUILTINS = new Set([
  'print','len','range','type','str','int','float','list','dict','set','tuple',
  'bool','bytes','bytearray','complex','frozenset','memoryview','object',
  'super','property','classmethod','staticmethod','enumerate','zip','map',
  'filter','sorted','reversed','any','all','sum','min','max','abs','round',
  'open','input','exit','quit','id','hash','dir','vars','getattr','setattr',
  'hasattr','delattr','isinstance','issubclass','callable','repr','format',
  'next','iter','pow','divmod','oct','hex','bin','chr','ord',
]);
const PY_RE = new RegExp(
  [
    /(?<triple_dq>"""[\s\S]*?"""|'''[\s\S]*?''')/.source,
    /(?<comment>#[^\n]*)/.source,
    /(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.source,
    /(?<number>\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:j)?\b)/.source,
    /(?<ident>[A-Za-z_]\w*)/.source,
    /(?<op>[+\-*/%&|^~!=<>@]+)/.source,
    /(?<punct>[{}[\](),;:.])/.source,
  ].join('|'),
  'g'
);

function tokenizePython(code: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  PY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PY_RE.exec(code)) !== null) {
    if (m.index > last) tokens.push({ text: code.slice(last, m.index), type: 'plain' });
    const g = m.groups!;
    let type: TokenType = 'plain';
    const text = m[0];
    if (g.triple_dq !== undefined) type = 'string';
    else if (g.comment !== undefined) type = 'comment';
    else if (g.string !== undefined) type = 'string';
    else if (g.number !== undefined) type = 'number';
    else if (g.ident !== undefined) {
      if (PY_KEYWORDS.has(text)) type = 'keyword';
      else if (PY_BUILTINS.has(text)) type = 'type';
      else {
        const next = code[m.index + text.length];
        if (next === '(') type = 'function_call';
        else if (/^[A-Z]/.test(text)) type = 'class_name';
        else type = 'plain';
      }
    }
    else if (g.op !== undefined) type = 'operator';
    else if (g.punct !== undefined) type = 'punctuation';
    tokens.push({ text, type });
    last = m.index + text.length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), type: 'plain' });
  return tokens;
}

/* ──────────────────────────────────────────────
   HTML tokenizer
   ────────────────────────────────────────────── */
const HTML_RE = new RegExp(
  [
    /(?<comment><!--[\s\S]*?-->)/.source,
    /(?<doctype><!DOCTYPE[^>]*>)/.source,
    /(?<open_tag><[a-zA-Z][a-zA-Z0-9\-:]*)/.source,
    /(?<close_tag><\/[a-zA-Z][a-zA-Z0-9\-:]*)/.source,
    /(?<self_close>\/>)/.source,
    /(?<tag_end>>)/.source,
    /(?<attr>[a-zA-Z\-:]+)(?=\s*=)/.source,
    /(?<string>"[^"]*"|'[^']*')/.source,
    /(?<entity>&[a-zA-Z#\d]+;)/.source,
  ].join('|'),
  'g'
);

function tokenizeHTMLSub(htmlCode: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  HTML_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_RE.exec(htmlCode)) !== null) {
    if (m.index > last) tokens.push({ text: htmlCode.slice(last, m.index), type: 'plain' });
    const g = m.groups!;
    let type: TokenType = 'plain';
    if (g.comment !== undefined) type = 'comment';
    else if (g.doctype !== undefined) type = 'comment';
    else if (g.open_tag !== undefined || g.close_tag !== undefined) type = 'jsx_tag';
    else if (g.self_close !== undefined || g.tag_end !== undefined) type = 'jsx_tag';
    else if (g.attr !== undefined) type = 'jsx_attr';
    else if (g.string !== undefined) type = 'string';
    else if (g.entity !== undefined) type = 'keyword';
    tokens.push({ text: m[0], type });
    last = m.index + m[0].length;
  }
  if (last < htmlCode.length) tokens.push({ text: htmlCode.slice(last), type: 'plain' });
  return tokens;
}

function tokenizeHTML(code: string): Token[] {
  const tokens: Token[] = [];
  const blockRe = /<style\b([^>]*)?>([\s\S]*?)<\/style>|<script\b([^>]*)?>([\s\S]*?)<\/script>/gi;
  blockRe.lastIndex = 0;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = blockRe.exec(code)) !== null) {
    const startIdx = m.index;
    const endIdx = blockRe.lastIndex;

    // Tokenize everything before the block with HTML tokenizer
    if (startIdx > last) {
      tokens.push(...tokenizeHTMLSub(code.slice(last, startIdx)));
    }

    const [, styleAttr, styleContent, scriptAttr, scriptContent] = m;

    if (styleContent !== undefined) {
      // It's a <style> block
      // 1. Tokenize opening <style...> tag
      const openTag = `<style${styleAttr || ""}>`;
      tokens.push(...tokenizeHTMLSub(openTag));

      // 2. Tokenize CSS content
      tokens.push(...tokenizeCSS(styleContent));

      // 3. Tokenize closing </style> tag
      tokens.push(...tokenizeHTMLSub("</style>"));
    } else if (scriptContent !== undefined) {
      // It's a <script> block
      // 1. Tokenize opening <script...> tag
      const openTag = `<script${scriptAttr || ""}>`;
      tokens.push(...tokenizeHTMLSub(openTag));

      // 2. Tokenize JS content
      tokens.push(...tokenizeJS(scriptContent));

      // 3. Tokenize closing </script> tag
      tokens.push(...tokenizeHTMLSub("</script>"));
    }

    last = endIdx;
  }

  // Tokenize the remaining part of the code
  if (last < code.length) {
    tokens.push(...tokenizeHTMLSub(code.slice(last)));
  }

  return tokens;
}

/* ──────────────────────────────────────────────
   CSS tokenizer
   ────────────────────────────────────────────── */
const CSS_RE = new RegExp(
  [
    /(?<comment>\/\*[\s\S]*?\*\/)/.source,
    /(?<at>@[a-zA-Z-]+)/.source,
    /(?<selector>(?::[a-zA-Z-]+|[.#]?[a-zA-Z][\w-]*)(?:[.:#\[\]"\*\s>+~,=^$|][\w"'\[\]#.()>+~,=^$|:\s-]*)?(?=\s*\{))/.source,
    /(?<property>[\w-]+)(?=\s*:)/.source,
    /(?<string>"[^"]*"|'[^']*')/.source,
    /(?<color>#[0-9a-fA-F]{3,8}\b)/.source,
    /(?<unit>\d+(?:\.\d+)?(?:px|em|rem|vh|vw|%|s|ms|deg|fr|ch|ex|vmin|vmax|pt|cm|mm)\b)/.source,
    /(?<number>\d+(?:\.\d+)?)/.source,
    /(?<function_call>[a-zA-Z-]+(?=\())/.source,
    /(?<punct>[{};,():])/.source,
  ].join('|'),
  'g'
);

function tokenizeCSS(code: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  CSS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CSS_RE.exec(code)) !== null) {
    if (m.index > last) tokens.push({ text: code.slice(last, m.index), type: 'plain' });
    const g = m.groups!;
    let type: TokenType = 'plain';
    if (g.comment !== undefined) type = 'comment';
    else if (g.at !== undefined) type = 'keyword';
    else if (g.selector !== undefined) type = 'selector';
    else if (g.property !== undefined) type = 'property';
    else if (g.string !== undefined) type = 'string';
    else if (g.color !== undefined) type = 'number';
    else if (g.unit !== undefined) type = 'unit';
    else if (g.number !== undefined) type = 'number';
    else if (g.function_call !== undefined) type = 'function_call';
    else if (g.punct !== undefined) type = 'punctuation';
    tokens.push({ text: m[0], type });
    last = m.index + m[0].length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last), type: 'plain' });
  return tokens;
}

/* ──────────────────────────────────────────────
   Markdown tokenizer (line-by-line)
   ────────────────────────────────────────────── */
function tokenizeMarkdown(code: string): Token[] {
  const tokens: Token[] = [];
  const lines = code.split('\n');
  lines.forEach((line, i) => {
    if (/^#{1,6}\s/.test(line)) {
      tokens.push({ text: line, type: 'md_heading' });
    } else if (/^>\s/.test(line)) {
      tokens.push({ text: line, type: 'md_blockquote' });
    } else if (/^[-*+]\s|^\d+\.\s/.test(line)) {
      tokens.push({ text: line, type: 'md_list' });
    } else {
      // inline: bold, italic, inline code, links
      const inlineRe = /(`[^`]+`)|(\*\*[^*]+\*\*)|(_[^_]+_|\*[^*]+\*)|(\[([^\]]+)\]\([^)]+\))/g;
      let lLast = 0;
      let lm: RegExpExecArray | null;
      inlineRe.lastIndex = 0;
      while ((lm = inlineRe.exec(line)) !== null) {
        if (lm.index > lLast) tokens.push({ text: line.slice(lLast, lm.index), type: 'plain' });
        if (lm[1]) tokens.push({ text: lm[0], type: 'md_code_inline' });
        else if (lm[2]) tokens.push({ text: lm[0], type: 'md_bold' });
        else if (lm[3]) tokens.push({ text: lm[0], type: 'md_italic' });
        else if (lm[4]) tokens.push({ text: lm[0], type: 'md_link' });
        lLast = lm.index + lm[0].length;
      }
      if (lLast < line.length) tokens.push({ text: line.slice(lLast), type: 'plain' });
    }
    if (i < lines.length - 1) tokens.push({ text: '\n', type: 'plain' });
  });
  return tokens;
}

/* ──────────────────────────────────────────────
   Public API
   ────────────────────────────────────────────── */
export function tokenize(code: string, filepath: string): Token[] {
  const lang = detectLang(filepath);
  try {
    switch (lang) {
      case 'js': case 'ts': return tokenizeJS(code);
      case 'json': return tokenizeJSON(code);
      case 'py': return tokenizePython(code);
      case 'html': return tokenizeHTML(code);
      case 'css': return tokenizeCSS(code);
      case 'md': return tokenizeMarkdown(code);
      default: return [{ text: code, type: 'plain' }];
    }
  } catch {
    // never crash the editor
    return [{ text: code, type: 'plain' }];
  }
}
