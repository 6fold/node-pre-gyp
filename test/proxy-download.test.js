'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const test = require('tape');
const tar = require('tar');
const install = require('../lib/install.js');

/**
 * Starts a counting HTTP CONNECT proxy on an ephemeral port. undici tunnels every protocol through CONNECT (TLS on
 * the tunnel only for https targets), so a plain-http origin exercises the full clientFactory path without needing
 * a certificate. net.Server does not emit 'connect', hence http.createServer. Accepted sockets are tracked so
 * teardown can destroy them: undici keeps pooled connections alive, which would otherwise hold the tape process
 * open.
 *
 * @param {Function} cb Receives { url, connectCount, openTunnels, teardown }.
 * @param {number} [failFirstConnectWith] When set, the first CONNECT is answered with this status
 *   instead of tunneling, to exercise retry of a transient proxy failure.
 */
function startProxy(cb, failFirstConnectWith) {
  let connects = 0;
  const sockets = new Set();
  const tunnels = new Set();
  const server = http.createServer();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('connect', (req, clientSocket, head) => {
    connects += 1;
    // Count only CONNECT tunnels: Cursor's editor probes localhost ports with plain HEAD requests, and
    // those inbound connections are not the download's sockets.
    tunnels.add(clientSocket);
    clientSocket.on('close', () => tunnels.delete(clientSocket));
    if (failFirstConnectWith && connects === 1) {
      clientSocket.write(`HTTP/1.1 ${failFirstConnectWith} Error\r\ncontent-length: 0\r\n\r\n`);
      clientSocket.end();
      return;
    }
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1', () => {
    cb({
      url: `http://127.0.0.1:${server.address().port}`,
      connectCount: () => connects,
      openTunnels: () => tunnels.size,
      teardown: () => {
        for (const s of sockets) s.destroy();
        server.close();
      }
    });
  });
}

/**
 * Starts a plain-http tarball server on an ephemeral port.
 *
 * @param {string} tarballPath Path to the tarball to serve for every request.
 * @param {Function} cb Receives { url, teardown }.
 */
function startTarballServer(tarballPath, cb) {
  const sockets = new Set();
  const body = fs.readFileSync(tarballPath);
  const server = http.createServer((req, res) => {
    // undici holds connections alive and needs an explicit body terminator; without it the response never ends.
    res.setHeader('content-length', body.length);
    res.end(body);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.listen(0, '127.0.0.1', () => {
    cb({
      url: `http://127.0.0.1:${server.address().port}`,
      teardown: () => {
        for (const s of sockets) s.destroy();
        server.close();
      }
    });
  });
}

test('downloads through an HTTP proxy via the place_binary clientFactory path', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-proxy-dl-'));
  const targetDir = path.join(work, 'b');
  // random bytes under a directory prefix: tar's strip: 1 then leaves a real file behind, and a truncated body
  // cannot hide in gzip-compressible data.
  const data = crypto.randomBytes(1024 * 1024);
  fs.mkdirSync(path.join(work, 'pkg'));
  fs.writeFileSync(path.join(work, 'pkg', 'probe.bin'), data);
  const tarball = path.join(work, 'pkg.tar.gz');

  tar.create({ gzip: true, file: tarball, cwd: work }, ['pkg']).then(() => {
    startTarballServer(tarball, (origin) => {
      startProxy((proxy) => {
        process.env.http_proxy = proxy.url;
        fs.mkdirSync(targetDir, { recursive: true });

        // place_binary is driven directly (exported for tests) because the install() harness requires an https
        // origin (versioning.validate_config), which would need a certificate - and the CI builder image ships
        // without openssl. The proxy/clientFactory path under test is identical either way.
        install.__test.place_binary(`${origin.url}/pkg.tar.gz`, targetDir, { retries: 0 }, (err) => {
          delete process.env.http_proxy;
          t.ifError(err);
          t.ok(proxy.connectCount() >= 1, 'the download went through the proxy CONNECT tunnel');
          const extracted = path.join(targetDir, 'probe.bin');
          t.ok(fs.existsSync(extracted), 'the tarball was extracted into the target directory');
          if (fs.existsSync(extracted)) {
            t.equal(fs.statSync(extracted).size, data.length, 'the extracted binary is intact');
          }
          // undici keeps pooled sockets alive for its keep-alive timeout (4s by default); place_binary
          // must destroy the dispatcher once the body is consumed, or the process lingers.
          setTimeout(() => {
            t.equal(proxy.openTunnels(), 0, 'the proxy socket is closed after the download completes');
            origin.teardown();
            proxy.teardown();
            fs.rmSync(work, { recursive: true, force: true });
            t.end();
          }, 300);
        });
      });
    });
  }, t.end);
});

test('retries a proxied download after a transient 503 on CONNECT', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-proxy-503-'));
  const targetDir = path.join(work, 'b');
  const data = crypto.randomBytes(64 * 1024);
  fs.mkdirSync(path.join(work, 'pkg'));
  fs.writeFileSync(path.join(work, 'pkg', 'probe.bin'), data);
  const tarball = path.join(work, 'pkg.tar.gz');

  tar.create({ gzip: true, file: tarball, cwd: work }, ['pkg']).then(() => {
    startTarballServer(tarball, (origin) => {
      // The first CONNECT fails with 503; the retry must tunnel through on the second attempt. undici nests the
      // proxy status two levels below the rejection, so this fails without a cause-chain walk.
      startProxy((proxy) => {
        process.env.http_proxy = proxy.url;
        fs.mkdirSync(targetDir, { recursive: true });
        install.__test.place_binary(`${origin.url}/pkg.tar.gz`, targetDir, { retries: 2, retry_delay: 50 }, (err) => {
          delete process.env.http_proxy;
          origin.teardown();
          proxy.teardown();
          t.ifError(err);
          t.ok(proxy.connectCount() >= 2, 'the failed CONNECT was retried');
          const extracted = path.join(targetDir, 'probe.bin');
          t.ok(fs.existsSync(extracted), 'the tarball was extracted after the retry');
          if (fs.existsSync(extracted)) {
            t.equal(fs.statSync(extracted).size, data.length, 'the extracted binary is intact');
          }
          fs.rmSync(work, { recursive: true, force: true });
          t.end();
        });
      }, 503);
    });
  }, t.end);
});

test('closes the proxy connection when a download times out against a silent proxy', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-silent-proxy-'));
  const targetDir = path.join(work, 'b');
  // A proxy that accepts the tunnel socket but never answers CONNECT: without destroying the dispatcher the
  // socket stays open (headersTimeout is 0) and the process never exits.
  const sockets = new Set();
  // Only sockets that actually sent a CONNECT belong to the download. Other local tools sometimes probe
  // ephemeral localhost ports (the Cursor editor sends `HEAD /` scans); counting those inbound connections
  // as leaks would make this assertion flaky off-CI.
  const tunnelSockets = new Set();
  const server = net.createServer((s) => {
    s.on('error', () => {});
    sockets.add(s);
    s.on('close', () => {
      sockets.delete(s);
      tunnelSockets.delete(s);
    });
    s.once('data', (d) => {
      if (d.subarray(0, 7).toString('latin1') === 'CONNECT') tunnelSockets.add(s);
    });
  });
  server.listen(0, '127.0.0.1', () => {
    process.env.http_proxy = `http://127.0.0.1:${server.address().port}`;
    // Port 45678 avoids the fetch spec's blocked-port list (port 1 is blocked and fails before any network
    // activity); the target is never dialed because the CONNECT goes to the silent proxy.
    install.__test.place_binary('http://127.0.0.1:45678/pkg.tar.gz', targetDir, { retries: 0, timeout: 300 }, (err) => {
      delete process.env.http_proxy;
      t.ok(err, 'the download fails');
      t.equal(err.name, 'TimeoutError', 'the failure is the per-attempt timeout');
      t.ok(err.message.includes('pkg.tar.gz'), 'the timeout message names the URL');
      // Give dispatcher.destroy() a moment to close the tunnel socket; without the fix it stays open.
      setTimeout(() => {
        t.equal(tunnelSockets.size, 0, 'the proxy socket is closed after the timeout');
        for (const s of sockets) s.destroy();
        server.close();
        fs.rmSync(work, { recursive: true, force: true });
        t.end();
      }, 300);
    });
  });
});
