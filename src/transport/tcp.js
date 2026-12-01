'use strict';
/**
 * Direct network printing (raw port 9100). Every phase has a deadline, so an unplugged printer
 * is reported in ~2.5 s instead of hanging. Error kinds:
 *   offline - host does not answer (unplugged, wrong IP, powered off)
 *   refused - host answers but nothing listens on the port
 *   timeout - connected but the printer stopped accepting data (paper out, jam)
 */
const net = require('node:net');

class TcpPrintError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

function classify(error) {
  const code = error && error.code;
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  return 'offline';
}

function sendTcp(opts) {
  const host = opts.host;
  const port = Number(opts.port) || 9100;
  const data = opts.data;
  const connectTimeoutMs = opts.connectTimeoutMs || 2500;
  const totalTimeoutMs = opts.totalTimeoutMs || 15000;

  return new Promise((resolve, reject) => {
    const started = Date.now();
    let done = false;
    let connected = false;
    const socket = new net.Socket();

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        // Data is in the OS send buffer; a graceful close still delivers it.
        setTimeout(() => socket.destroy(), 1500).unref();
        resolve({ ms: Date.now() - started, bytes: data.length });
      }
    };

    const connectTimer = setTimeout(() => {
      if (!connected) finish(new TcpPrintError('offline', `No answer from ${host}:${port}`));
    }, connectTimeoutMs);
    const totalTimer = setTimeout(() => {
      finish(new TcpPrintError('timeout', `Printer ${host}:${port} stopped accepting data`));
    }, totalTimeoutMs);

    socket.setNoDelay(true);
    socket.on('error', (error) => finish(new TcpPrintError(classify(error), `${host}:${port} ${error.code || error.message}`)));
    socket.on('data', () => {}); // status bytes some printers send back
    socket.connect(port, host, () => {
      connected = true;
      clearTimeout(connectTimer);
      socket.end(data, () => finish(null));
    });
  });
}

/** Is something listening? Brings a printer back online without printing. */
function probeTcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const end = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => end({ ok: false, kind: 'offline' }), timeoutMs || 1500);
    socket.on('error', (error) => end({ ok: false, kind: classify(error) }));
    socket.connect(Number(port) || 9100, host, () => end({ ok: true }));
  });
}

module.exports = { sendTcp, probeTcp, TcpPrintError };
