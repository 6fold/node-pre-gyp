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
 * @param {Function} cb Receives { url, connectCount, teardown }.
 */
function startProxy(cb) {
  let connects = 0;
  const sockets = new Set();
  const server = http.createServer();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('connect', (req, clientSocket, head) => {
    connects += 1;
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
          origin.teardown();
          proxy.teardown();
          t.ifError(err);
          t.ok(proxy.connectCount() >= 1, 'the download went through the proxy CONNECT tunnel');
          const extracted = path.join(targetDir, 'probe.bin');
          t.ok(fs.existsSync(extracted), 'the tarball was extracted into the target directory');
          if (fs.existsSync(extracted)) {
            t.equal(fs.statSync(extracted).size, data.length, 'the extracted binary is intact');
          }
          fs.rmSync(work, { recursive: true, force: true });
          t.end();
        });
      });
    });
  }, t.end);
});
