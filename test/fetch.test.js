'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const test = require('tape');
const tar = require('tar');
const install = require('../lib/install.js');
const { setupMockAgent, teardownMockAgent, pendingCount } = require('./mock.util.js');

test('should follow redirects', (t) => {
  // always use mock host for this test
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';

  // dummy tar.gz data, contains a blank directory.
  const targz = 'H4sICPr8u1oCA3kudGFyANPTZ6A5MDAwMDc1VQDTZhAaCGA0hGNobGRqZm5uZmxupGBgaGhiZsKgYMpAB1BaXJJYBHRKYk5pcioedeUZqak5+D2J5CkFhlEwCkbBKBjkAAAyG1ofAAYAAA==';


  // mock an HTTP redirect and its target
  const pool = setupMockAgent(origin);
  pool.intercept({ path: /\/node-pre-gyp\/node-pre-gyp-test-app1\/v0.1.0\/Release\/node-v\d+-\S+.tar.gz/, method: 'GET' })
    .reply(302, '', {
      headers: {
        location: `${origin}/otherapp.tar.gz`
      }
    });
  pool.intercept({ path: '/otherapp.tar.gz', method: 'GET' })
    .reply(200, Buffer.from(targz, 'base64'));

  const opts = {
    opts: {
      'build-from-source': false,
      'update-binary': true
    }
  };

  // cd into app directory
  process.chdir('test/app1');

  // get data from package.json
  opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
  // data in package.json may be changed from mock to real bucket by user.
  // make sure host is always pointing to the mocked bucket as set above
  opts.package_json.binary.host = origin;

  // run the command by calling the function
  install(opts, [], (err) => {
    t.ifError(err); // worked fine
    t.equal(pendingCount(), 0); // all mocks consumed
    teardownMockAgent();
    t.end();
  });
});

test('download install calls back only after the binary is fully written', (t) => {
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';
  const appDir = path.join(__dirname, 'app1');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'npg-download-'));
  // random bytes so gzip can't shrink the tarball: the response body then ends
  // well before tar has written everything to disk (see #1009)
  const data = crypto.randomBytes(5 * 1024 * 1024);
  fs.mkdirSync(path.join(work, 'pkg'));
  fs.writeFileSync(path.join(work, 'pkg', 'big.bin'), data);
  const tarball = path.join(work, 'pkg.tar.gz');

  tar.create({ gzip: true, file: tarball, cwd: work }, ['pkg']).then(() => {
    const pool = setupMockAgent(origin);
    pool.intercept({ path: /\/node-pre-gyp\/node-pre-gyp-test-app1\/v0.1.0\/Release\/node-v\d+-\S+.tar.gz/, method: 'GET' })
      .reply(200, fs.readFileSync(tarball));

    process.chdir(appDir);
    const opts = {
      opts: {
        'build-from-source': false,
        'update-binary': true
      }
    };
    opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
    opts.package_json.binary.host = origin;

    install(opts, [], (err) => {
      t.ifError(err);
      t.equal(pendingCount(), 0);
      const extracted = path.join(appDir, 'lib', 'binding', 'big.bin');
      t.equal(fs.statSync(extracted).size, data.length, 'binary is fully written when install calls back');
      fs.rmSync(extracted, { force: true });
      fs.rmSync(work, { recursive: true, force: true });
      teardownMockAgent();
      t.end();
    });
  }, t.end);
});

test('should escape every plus in the url', (t) => {
  // always use mock host for this test
  const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';

  const requested = [];
  const pool = setupMockAgent(origin);
  pool.intercept({ path: () => true, method: 'GET' })
    .reply((opts) => {
      requested.push(opts.path);
      return { statusCode: 404 };
    });

  const opts = {
    opts: {
      'build-from-source': false,
      'update-binary': true
    }
  };

  opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
  opts.package_json.version = '0.1.0+build.1';
  opts.package_json.binary.host = origin;
  opts.package_json.binary.remote_path = './{version}+{build}';
  opts.package_json.binary.package_name = '{module_name}-{version}+{build}.tar.gz';

  install(opts, [], (err) => {
    t.ok(err, 'the mock has no binary');
    t.deepEqual(requested, ['/0.1.0%2Bbuild.1/app1-0.1.0%2Bbuild.1.tar.gz']);
    teardownMockAgent();
    t.end();
  });
});
