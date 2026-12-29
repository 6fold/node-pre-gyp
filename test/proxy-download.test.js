'use strict';

const child_process = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');

const test = require('tape');
const tar = require('tar');
const install = require('../lib/install.js');

/**
 * Generates an ephemeral self-signed certificate for 127.0.0.1. No key material is committed; the test disables TLS
 * verification for its duration because the install.js undici path does not forward custom CAs to the connector.
 *
 * @param {string} dir Directory to write key.pem and cert.pem into.
 */
function makeSelfSignedCert(dir) {
  child_process.execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', path.join(dir, 'key.pem'),
    '-out', path.join(dir, 'cert.pem'),
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'
  ], { stdio: 'ignore' });
}

/**
 * Starts a counting HTTP CONNECT proxy on an ephemeral port. undici tunnels every protocol through CONNECT (TLS on
 * the tunnel only for https targets), so a plain-http proxy in front of an https origin exercises the full path.
 * net.Server does not emit 'connect', hence http.createServer. Accepted sockets are tracked so teardown can destroy
 * them: undici keeps pooled connections alive, which would otherwise hold the tape process open.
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
 * Starts an https tarball server on an ephemeral port using the self-signed cert in tlsDir.
 *
 * @param {string} tarballPath Path to the tarball to serve for every request.
 * @param {string} tlsDir Directory holding key.pem and cert.pem.
 * @param {Function} cb Receives { url, teardown }.
 */
function startTarballServer(tarballPath, tlsDir, cb) {
  const sockets = new Set();
  const body = fs.readFileSync(tarballPath);
  const server = https.createServer({
    key: fs.readFileSync(path.join(tlsDir, 'key.pem')),
    cert: fs.readFileSync(path.join(tlsDir, 'cert.pem'))
  }, (req, res) => {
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
      url: `https://127.0.0.1:${server.address().port}`,
      teardown: () => {
        for (const s of sockets) s.destroy();
        server.close();
      }
    });
  });
}

test('downloads through an HTTP proxy via the install.js clientFactory path', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-proxy-dl-'));
  // random bytes under a directory prefix: tar's strip: 1 then leaves a real file behind, and a truncated body
  // cannot hide in gzip-compressible data.
  const data = crypto.randomBytes(1024 * 1024);
  fs.mkdirSync(path.join(work, 'pkg'));
  fs.writeFileSync(path.join(work, 'pkg', 'probe.bin'), data);
  const tarball = path.join(work, 'pkg.tar.gz');

  tar.create({ gzip: true, file: tarball, cwd: work }, ['pkg']).then(() => {
    makeSelfSignedCert(work);
    startTarballServer(tarball, work, (origin) => {
      startProxy((proxy) => {
        process.env.http_proxy = proxy.url;
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        const opts = {
          opts: {
            'build-from-source': false,
            'update-binary': true,
            retries: 0
          },
          package_json: {
            name: 'probe',
            version: '1.0.0',
            main: 'probe.js',
            binary: {
              module_name: 'probe',
              module_path: path.join(work, 'b'),
              host: origin.url,
              remote_path: './',
              package_name: 'probe.tar.gz'
            }
          }
        };

        install(opts, [], (err) => {
          delete process.env.http_proxy;
          delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
          origin.teardown();
          proxy.teardown();
          t.ifError(err);
          t.ok(proxy.connectCount() >= 1, 'the download went through the proxy CONNECT tunnel');
          const extracted = path.join(work, 'b', 'probe.bin');
          t.ok(fs.existsSync(extracted), 'the tarball was extracted into module_path');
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
