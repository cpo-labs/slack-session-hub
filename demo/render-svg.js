#!/usr/bin/env node
/**
 * render-svg.js - writes docs/images/demo.svg from a real run of the demo (npm run demo): `node demo/render-svg.js`.
 * The picture shows a part of the steps; the text is the unchanged output, only wrapped at 104 columns.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runDemo } = require('./demo');

const COLUMNS = 104;
const CHAR = 7.83; // width of one character at font size 13
const LINE = 19;
const PAD = 18;
const BAR = 34;
const SHOWN = ['offline overnight', 'waiting for an answer', 'Without your approval', 'After you approved'];
const STYLE = { note: 'fill="#8b949e"', command: 'fill="#7ee787"', output: 'fill="#e6edf3"' };
const PREFIX = { note: '# ', command: '$ ', output: '' };

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Wrap at word boundaries; continuation lines are indented. */
function wrap(line) {
  const out = [];
  let rest = line;
  while (rest.length > COLUMNS) {
    const cut = rest.lastIndexOf(' ', COLUMNS);
    const at = cut > 40 ? cut : COLUMNS;
    out.push(rest.slice(0, at));
    rest = `    ${rest.slice(at).trimStart()}`;
  }
  return [...out, rest];
}

async function main() {
  const lines = [];
  let shown = false;
  await runDemo((kind, text) => {
    if (kind === 'note') {
      shown = SHOWN.some((s) => text.includes(s));
      if (shown && lines.length) lines.push({ kind: 'output', text: '' });
    }
    if (shown) for (const l of `${PREFIX[kind]}${text}`.split('\n')) for (const w of wrap(l)) lines.push({ kind, text: w });
  });
  const width = Math.ceil(COLUMNS * CHAR + 2 * PAD);
  const height = BAR + lines.length * LINE + PAD;
  const rows = lines.map(({ kind, text }, i) => (text
    ? `  <text x="${PAD}" y="${BAR + 14 + i * LINE}" ${STYLE[kind]} xml:space="preserve">${escape(text)}</text>` : '')).filter(Boolean);
  const dots = ['#ff5f57', '#febc2e', '#28c840'].map((c, i) => `  <circle cx="${PAD + 4 + i * 18}" cy="16" r="5" fill="${c}"/>`);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Terminal: the daemon catches up after a night offline, the inbox lists open messages, a reply is sent only after approval">`,
    `  <rect width="${width}" height="${height}" rx="8" fill="#0d1117"/>`,
    ...dots,
    '  <g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13">',
    ...rows,
    '  </g>',
    '</svg>',
  ].join('\n');
  const file = path.join(__dirname, '..', 'docs', 'images', 'demo.svg');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${svg}\n`);
  process.stdout.write(`${path.relative(process.cwd(), file)}: ${lines.length} lines\n`);
}

main().catch((err) => {
  process.stderr.write(`render failed: ${err.message}\n`);
  process.exit(1);
});
