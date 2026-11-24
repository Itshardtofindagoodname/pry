// CodeMirror 6 editor: highlighting for ~25 languages, real syntax-error linting
// (from the parse tree) plus style and safety lints. Works fully offline.
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor, highlightSpecialChars, rectangularSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, foldGutter, foldKeymap, StreamLanguage, indentUnit, syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { linter, lintGutter, lintKeymap, forceLinting } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { python } from '@codemirror/lang-python';
import { markdown } from '@codemirror/lang-markdown';
import { yaml } from '@codemirror/lang-yaml';
import { go } from '@codemirror/lang-go';
import { rust } from '@codemirror/lang-rust';
import { cpp } from '@codemirror/lang-cpp';
import { java } from '@codemirror/lang-java';
import { php } from '@codemirror/lang-php';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { csharp, kotlin, dart } from '@codemirror/legacy-modes/mode/clike';

const legacy = m => () => StreamLanguage.define(m);

// ext -> [label, factory, kind]; kind drives which lints make sense
const LANGS = {
  js: ['JavaScript', () => javascript({ jsx: true }), 'code'], mjs: ['JavaScript', () => javascript({ jsx: true }), 'code'],
  cjs: ['JavaScript', () => javascript({ jsx: true }), 'code'], jsx: ['JSX', () => javascript({ jsx: true }), 'code'],
  ts: ['TypeScript', () => javascript({ typescript: true }), 'code'], tsx: ['TSX', () => javascript({ typescript: true, jsx: true }), 'code'],
  json: ['JSON', () => json(), 'json'], jsonc: ['JSON', () => json(), 'code'], map: ['JSON', () => json(), 'json'],
  html: ['HTML', () => html(), 'code'], htm: ['HTML', () => html(), 'code'], vue: ['Vue', () => html(), 'code'], svelte: ['Svelte', () => html(), 'code'],
  css: ['CSS', () => css(), 'code'], scss: ['SCSS', () => css(), 'code'], less: ['Less', () => css(), 'code'],
  py: ['Python', () => python(), 'code'], pyw: ['Python', () => python(), 'code'],
  md: ['Markdown', () => markdown(), 'prose'], markdown: ['Markdown', () => markdown(), 'prose'],
  yml: ['YAML', () => yaml(), 'yaml'], yaml: ['YAML', () => yaml(), 'yaml'],
  go: ['Go', () => go(), 'go'], rs: ['Rust', () => rust(), 'code'],
  c: ['C', () => cpp(), 'code'], h: ['C header', () => cpp(), 'code'], cc: ['C++', () => cpp(), 'code'], cpp: ['C++', () => cpp(), 'code'], hpp: ['C++', () => cpp(), 'code'],
  java: ['Java', () => java(), 'code'], php: ['PHP', () => php(), 'code'], sql: ['SQL', () => sql(), 'code'],
  xml: ['XML', () => xml(), 'code'], svg: ['SVG', () => xml(), 'code'], xsl: ['XSLT', () => xml(), 'code'], csproj: ['XML', () => xml(), 'code'],
  sh: ['Shell', legacy(shell), 'code'], bash: ['Shell', legacy(shell), 'code'], zsh: ['Shell', legacy(shell), 'code'],
  toml: ['TOML', legacy(toml), 'code'], ps1: ['PowerShell', legacy(powerShell), 'code'], rb: ['Ruby', legacy(ruby), 'code'],
  lua: ['Lua', legacy(lua), 'code'], swift: ['Swift', legacy(swift), 'code'], cs: ['C#', legacy(csharp), 'code'],
  kt: ['Kotlin', legacy(kotlin), 'code'], dart: ['Dart', legacy(dart), 'code'],
  properties: ['Properties', legacy(properties), 'code'], ini: ['INI', legacy(properties), 'code'], env: ['Env', legacy(properties), 'code'],
  txt: ['Plain text', null, 'prose'], log: ['Log', null, 'prose'],
  png: ['Image', null, 'prose'], jpg: ['Image', null, 'prose'], jpeg: ['Image', null, 'prose'], gif: ['Image', null, 'prose'], webp: ['Image', null, 'prose'], ico: ['Icon', null, 'prose'], bmp: ['Image', null, 'prose'],
  pdf: ['PDF', null, 'prose'], zip: ['Archive', null, 'prose'], gz: ['Archive', null, 'prose'], woff2: ['Font', null, 'prose'], mp4: ['Video', null, 'prose'], mp3: ['Audio', null, 'prose'],
};
const BY_NAME = { dockerfile: ['Dockerfile', legacy(dockerFile), 'code'], makefile: ['Makefile', null, 'tabs'], '.gitignore': ['Ignore list', null, 'prose'], '.pryremove': ['Ignore list', null, 'prose'], license: ['License', null, 'prose'] };

export function langInfo(filename) {
  const base = (filename || '').split('/').pop().toLowerCase();
  if (BY_NAME[base]) return BY_NAME[base];
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return LANGS[ext] || ['Plain text', null, 'prose'];
}

// ---- theme (colors come from CSS variables, so light/dark and custom CSS just work) ----
const hl = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: 'var(--c-keyword)' },
  { tag: [t.string, t.special(t.string), t.character], color: 'var(--c-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--c-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--c-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--c-func)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--c-type)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--c-prop)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--c-tag)' },
  { tag: [t.punctuation, t.separator, t.bracket, t.operator], color: 'var(--c-punct)' },
  { tag: [t.regexp, t.escape], color: 'var(--c-attr)' },
  { tag: [t.link, t.url], color: 'var(--c-link)', textDecoration: 'underline' },
  { tag: [t.heading, t.strong], color: 'var(--c-heading)', fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.inserted, color: 'var(--c-inserted)' },
  { tag: t.deleted, color: 'var(--c-deleted)' },
  { tag: t.invalid, color: 'var(--danger)' },
]);

const theme = EditorView.theme({
  '&': { color: 'var(--text)', backgroundColor: 'var(--surface)' },
  '.cm-content': { caretColor: 'var(--ember)' },
  '.cm-cursor': { borderLeftColor: 'var(--ember)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--ember) 32%, transparent) !important' },
  '.cm-gutters': { backgroundColor: 'var(--surface)', color: 'var(--muted)', border: 'none', paddingRight: '4px' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 6%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 10%, transparent)', color: 'var(--text)' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--ember) 30%, transparent)', outline: 'none' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 22%, transparent)' },
  '.cm-tooltip': { border: '1px solid var(--border)', backgroundColor: 'var(--surface)', borderRadius: '10px', boxShadow: 'var(--shadow)', overflow: 'hidden' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)', color: 'var(--text)' },
  '.cm-diagnostic': { fontFamily: 'var(--font)', padding: '6px 10px' },
  '.cm-panels': { backgroundColor: 'var(--surface-2)', color: 'var(--text)', borderTop: '1px solid var(--border)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 30%, transparent)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--muted)' },
});

// ---- linting ----
const SECRETS = [
  [/AKIA[0-9A-Z]{16}/, 'Looks like an AWS access key'],
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, 'Private key in the file'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'Looks like a GitHub token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'Looks like a Slack token'],
  [/\bpry_[a-f0-9]{30,}/, 'Looks like a pry token'],
  [/\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["'][^"'\s]{8,}["']/i, 'Possible hard-coded secret'],
];

function lintDoc(view, kind, name, onDiags) {
  const { state } = view;
  const doc = state.doc;
  const out = [];
  const push = (d) => { if (out.length < 400) out.push(d); };

  // 1) real syntax errors from the language parser
  try {
    const tree = ensureSyntaxTree(state, doc.length, 150) || syntaxTree(state);
    let n = 0;
    tree.iterate({
      enter(node) {
        if (node.type.isError && n < 25) {
          n++;
          let from = node.from, to = node.to;
          if (to <= from) { if (from < doc.length) to = from + 1; else from = Math.max(0, from - 1); }
          push({ from, to: Math.min(to, from + 40), severity: 'error', message: 'Syntax error here', source: 'syntax' });
        }
      },
    });
    if (kind === 'json' && !out.length && doc.length < 3_000_000) {
      try { JSON.parse(doc.toString()); }
      catch (e) {
        const m = /position (\d+)/.exec(e.message);
        const at = m ? Math.min(+m[1], doc.length) : 0;
        push({ from: at, to: Math.min(at + 1, doc.length), severity: 'error', message: e.message.replace(/ in JSON.*/, ''), source: 'json' });
      }
    }
  } catch { /* parser unavailable: skip syntax lint */ }

  // 2) style & safety lints, line by line
  const lines = doc.lines;
  const maxLines = Math.min(lines, 30000);
  let tabIndent = 0, spaceIndent = 0;
  for (let i = 1; i <= maxLines; i++) {
    const l = doc.line(i);
    const c = l.text.charCodeAt(0);
    if (c === 9) tabIndent++; else if (c === 32 && /^ +\S/.test(l.text)) spaceIndent++;
  }
  const wantTabs = kind === 'go' || kind === 'tabs';
  const majorityTabs = wantTabs || tabIndent > spaceIndent;
  let todo = 0, trail = 0, mixed = 0, longs = 0, secrets = 0, conflicts = 0;
  const isMin = /\.min\./.test(name);
  for (let i = 1; i <= maxLines; i++) {
    const l = doc.line(i);
    const s = l.text;
    if (s.length === 0) continue;
    if (/^(<{7} |={7}$|>{7} )/.test(s) && conflicts++ < 10) {
      push({ from: l.from, to: l.to, severity: 'error', message: 'Unresolved merge conflict marker', source: 'pry' });
      continue;
    }
    if (kind !== 'prose' && /[ \t]+$/.test(s) && trail++ < 40 && !(kind === 'code' && s.trim() === '')) {
      const m = /[ \t]+$/.exec(s);
      if (!(name.endsWith('.md') && m[0] === '  ')) {
        push({ from: l.from + m.index, to: l.to, severity: 'warning', message: 'Trailing whitespace', source: 'style',
          actions: [{ name: 'Remove', apply(v, from, to) { v.dispatch({ changes: { from, to } }); } }] });
      }
    }
    if (kind !== 'prose' && kind !== 'json') {
      const lead = /^[ \t]+/.exec(s);
      if (lead) {
        const hasTab = lead[0].includes('\t'), hasSp = lead[0].includes(' ');
        if (kind === 'yaml' && hasTab && mixed++ < 15) push({ from: l.from, to: l.from + lead[0].length, severity: 'error', message: 'YAML forbids tab characters for indentation', source: 'yaml' });
        else if (hasTab && hasSp && mixed++ < 15) push({ from: l.from, to: l.from + lead[0].length, severity: 'warning', message: 'Mixed tabs and spaces in indentation', source: 'style' });
        else if (kind !== 'yaml' && majorityTabs && hasSp && !hasTab && lead[0].length >= 2 && tabIndent > 0 && mixed++ < 15) push({ from: l.from, to: l.from + lead[0].length, severity: 'warning', message: wantTabs ? 'This language indents with tabs' : 'Spaces here, but the rest of the file indents with tabs', source: 'style' });
        else if (kind !== 'yaml' && !majorityTabs && hasTab && !hasSp && spaceIndent > 0 && mixed++ < 15) push({ from: l.from, to: l.from + lead[0].length, severity: 'warning', message: 'Tab here, but the rest of the file indents with spaces', source: 'style' });
      }
    }
    if (s.length > 200 && !isMin && kind !== 'prose' && kind !== 'json' && longs++ < 8) {
      push({ from: l.from + 200, to: l.to, severity: 'info', message: `Very long line (${s.length} characters)`, source: 'style' });
    }
    if (kind === 'code' || kind === 'go') {
      if (/\bdebugger\s*;?\s*$/.test(s) && !/\/\//.test(s.split('debugger')[0])) push({ from: l.from, to: l.to, severity: 'warning', message: 'Leftover debugger statement', source: 'pry' });
      if (todo < 15 && /(?:\/\/|#|\/\*|<!--)\s*(TODO|FIXME|XXX|HACK)\b/.test(s)) { todo++; push({ from: l.from, to: l.to, severity: 'info', message: 'Open TODO marker', source: 'note' }); }
    }
    if (secrets < 10 && s.length < 600) {
      for (const [re, msg] of SECRETS) if (re.test(s)) { secrets++; push({ from: l.from, to: l.to, severity: 'warning', message: msg + ' - secrets don\'t belong in version control', source: 'safety' }); break; }
    }
  }
  if (kind !== 'prose' && kind !== 'json' && doc.length > 0 && doc.sliceString(doc.length - 1) !== '\n' && kind !== 'tabs') {
    push({ from: Math.max(0, doc.length - 1), to: doc.length, severity: 'info', message: 'File does not end with a newline', source: 'style',
      actions: [{ name: 'Add', apply(v) { v.dispatch({ changes: { from: v.state.doc.length, insert: '\n' } }); } }] });
  }
  if (onDiags) {
    const c = { error: 0, warning: 0, info: 0 };
    out.forEach(d => c[d.severity]++);
    queueMicrotask(() => onDiags(c));
  }
  return out;
}

/**
 * createEditor({ parent, doc, filename, readOnly, tabSize, wrap, lint, gutter, onChange, onStatus })
 * returns { view, getValue, setValue, destroy, label }
 */
export function createEditor(o) {
  const cur = { name: o.filename || '' };
  let [label, factory, kind] = langInfo(cur.name);
  const langC = new Compartment();
  const wrapC = new Compartment();
  const exts = [
    theme, syntaxHighlighting(hl, { fallback: true }), langC.of(factory ? factory() : []),
    highlightSpecialChars(), drawSelection(), EditorState.allowMultipleSelections.of(true),
    bracketMatching(), highlightSelectionMatches(),
    keymap.of([...searchKeymap, ...foldKeymap]),
    wrapC.of(o.wrap ? EditorView.lineWrapping : []),
    indentUnit.of(' '.repeat(o.tabSize || 2)), EditorState.tabSize.of(o.tabSize || 2),
  ];
  if (o.gutter !== false) exts.push(lineNumbers(), foldGutter());
  if (o.lineSep) exts.push(EditorState.lineSeparator.of('\n')); // keep a stray \r as a character instead of rewriting line endings
  if (o.extensions) exts.push(...o.extensions);
  if (o.readOnly) exts.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
  else exts.push(
    history(), indentOnInput(), closeBrackets(), autocompletion(), dropCursor(), rectangularSelection(),
    highlightActiveLine(), highlightActiveLineGutter(),
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
  );
  if (o.lint !== false && o.gutter !== false) {
    exts.push(linter(v => lintDoc(v, kind, cur.name, o.onDiags), { delay: 350 }), lintGutter());
  }
  exts.push(EditorView.updateListener.of(u => {
    if (u.docChanged && o.onChange) o.onChange(u.state.doc.toString());
    if ((u.docChanged || u.selectionSet) && o.onStatus) {
      const p = u.state.selection.main.head, ln = u.state.doc.lineAt(p);
      o.onStatus({ line: ln.number, col: p - ln.from + 1, lines: u.state.doc.lines, chars: u.state.doc.length });
    }
  }));
  const view = new EditorView({ state: EditorState.create({ doc: o.doc || '', extensions: exts }), parent: o.parent });
  if (o.onStatus) o.onStatus({ line: 1, col: 1, lines: view.state.doc.lines, chars: view.state.doc.length });
  const api = {
    view, get label() { return label; }, get kind() { return kind; },
    getValue: () => view.state.doc.toString(),
    setValue: v => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } }),
    setWrap: on => view.dispatch({ effects: wrapC.reconfigure(on ? EditorView.lineWrapping : []) }),
    /** Re-detect language + lint rules when the file name changes (new-file flow). */
    setFilename(name) {
      cur.name = name;
      const info = langInfo(name);
      if (info[0] === label && info[2] === kind) return label;
      [label, factory, kind] = info;
      view.dispatch({ effects: langC.reconfigure(factory ? factory() : []) });
      forceLinting(view);
      return label;
    },
    goto(line) {
      const ln = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
      view.dispatch({ selection: { anchor: ln.from }, effects: EditorView.scrollIntoView(ln.from, { y: 'center' }) });
      view.focus();
    },
    destroy: () => view.destroy(),
  };
  return api;
}
