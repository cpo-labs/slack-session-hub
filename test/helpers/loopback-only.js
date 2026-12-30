'use strict';
/*
 * Network guard for tests: throws on every TCP connection attempt whose target is not loopback (so also http, https and
 * tls; Unix sockets stay allowed). Loaded with `node --require` for the test run (package.json) and in child processes.
 * Reports one line "loopback-only: blocked <host>:<port>" on stderr, plus one line into the file named by
 * LOOPBACK_ONLY_LOG if set (evidence over a whole run). Not covered: UDP and DNS.
 */
const fs = require('fs');
const net = require('net');

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/;
const original = net.Socket.prototype.connect;

net.Socket.prototype.connect = function connect(...args) {
  const [opts] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args); // net.connect passes already normalized arguments
  if (!opts.path) {
    const host = String(opts.host || 'localhost');
    if (!LOOPBACK.test(host)) {
      const row = `loopback-only: blocked ${host}:${opts.port}\n`;
      process.stderr.write(row);
      if (process.env.LOOPBACK_ONLY_LOG) fs.appendFileSync(process.env.LOOPBACK_ONLY_LOG, row);
      throw new Error(`loopback-only: blocked ${host}:${opts.port}`);
    }
  }
  return original.apply(this, args);
};
