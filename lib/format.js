/**
 * format.js - everything the tools print goes through here.
 *
 * Texts and names from Slack are written by other people. Printed raw, a message could steer the terminal (escape
 * sequences, for example to write the clipboard) or forge output: a line break followed by "[2026-03-02 09:41] Ada: yes"
 * would look like a second message, "LAST_TS=..." like the result of watch.js.
 *
 * Contract: `clean` removes control characters and keeps line breaks and tabs; `oneLine` is for names and other fields that
 * must not break the line; `block` is for message texts, further lines are indented so that none starts at the margin.
 * `print` and `printError` are the only ways to stdout and stderr and clean once more.
 */

// C0 without tab and line feed, DEL, C1, and the invisible characters that reorder text (bidirectional overrides).
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const LINE_BREAK = /\r\n|[\r\v\f\u0085\u2028\u2029]/g;
const INDENT = '    ';

const clean = (value) => String(value ?? '').replace(LINE_BREAK, '\n').replace(CONTROL, '');
const oneLine = (value) => clean(value).replace(/\s+/g, ' ').trim();
const block = (value) => clean(value).split('\n').join(`\n${INDENT}`);

const print = (text) => { process.stdout.write(clean(text)); };
const printError = (text) => { process.stderr.write(clean(text)); };

/** Slack timestamp as local time, "2026-03-02 09:41". */
function tsToLocal(slackTs) {
  const d = new Date(Number(slackTs) * 1000);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** One message as text: "[time] #channel Name (thread): text  (ts ...)". */
function messageLine(m, { who, where, text = m.text }) {
  const place = where ? `${oneLine(where)} ` : '';
  const thread = m.thread_ts && m.thread_ts !== m.ts ? ' (thread)' : '';
  return `[${tsToLocal(m.ts)}] ${place}${oneLine(who)}${thread}: ${block(text)}  (ts ${oneLine(m.ts)})\n`;
}

module.exports = { INDENT, clean, oneLine, block, print, printError, tsToLocal, messageLine };
