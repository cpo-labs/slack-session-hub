/**
 * args.js - strict command line arguments.
 *
 * Contract: parseArgs(command, args, { flags, options }) -> { '--yes': true, '--since': '7d', rest: [...] }. Unknown
 * arguments starting with "--", repeated ones and options without a value are errors, never silently ignored or taken as
 * text. "--" ends the switches: everything after it is content, even if it looks like a switch.
 */

function parseArgs(command, args, { flags = [], options = [] } = {}) {
  const out = { rest: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      out.rest.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      out.rest.push(arg);
      continue;
    }
    if (!flags.includes(arg) && !options.includes(arg)) {
      throw new Error(`${command}: unknown option "${arg}". If it belongs to the content, put "--" before it.`);
    }
    if (arg in out) throw new Error(`${command}: ${arg} is given twice`);
    if (flags.includes(arg)) {
      out[arg] = true;
      continue;
    }
    i += 1;
    if (args[i] === undefined || args[i].startsWith('--')) throw new Error(`${command}: ${arg} needs a value`);
    out[arg] = args[i];
  }
  return out;
}

module.exports = { parseArgs };
