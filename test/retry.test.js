'use strict';

const fs = require('fs');
const path = require('path');
const test = require('tape');
const install = require('../lib/install.js');
const { setupMockAgent, teardownMockAgent, pendingCount } = require('./mock.util.js');

const {
  resolve_retry_opts,
  is_retryable_status,
  is_retryable_error,
  format_fetch_error,
  backoff_delay,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_DELAY,
  DEFAULT_TIMEOUT,
  MAX_RETRY_DELAY
} = install.__test;

// Dummy tar.gz data - contains a blank directory
const targz = 'H4sICPr8u1oCA3gudGFyANPTZ6A5MDAwMDc1VQDTZhAaCGA0hGNobGRqZm5uZmxupGBgaGhiZsKgYMpAB1BaXJJYBHRKYk5pcioedeUZqak5+D2J5CkFhlEwCkbBKBjkAAAyG1ofAAYAAA==';

const projectRoot = path.join(__dirname, '..');
const origin = 'https://npg-mock-bucket.s3.us-east-1.amazonaws.com';

// Mirrors undici's real nesting for a failed proxy CONNECT: the rejection is a bare TypeError, the
// cancellation error is its cause, and the AbortError carrying the proxy status is two levels below that.
const nestedProxyError = (status) => new TypeError('fetch failed', {
  cause: new Error('Request was cancelled.', {
    cause: Object.assign(new Error(`Proxy response (${status}) !== 200 when HTTP Tunneling`), { code: 'UND_ERR_ABORTED' })
  })
});

/**
 * Builds the tarball path matcher. Returns a fresh RegExp each call so every intercept owns its own matcher.
 *
 * @returns {RegExp} Matcher for the app1 test tarball path.
 */
function tarballPath() {
  return /\/node-pre-gyp\/node-pre-gyp-test-app1\/v0.1.0\/Release\/node-v\d+-\S+.tar.gz/;
}

/**
 * Builds install options for the app1 fixture, pointed at the mocked origin. Retry settings are passed through the same
 * gyp.opts path the feature uses, so a broken config copy shows up as a slow or failing test rather than a silent pass.
 *
 * @param {Object} [retryOpts] Retry settings to merge into opts, such as retries and retry_delay.
 * @returns {Object} Options object suitable for passing to install().
 */
function buildOpts(retryOpts = {}) {
  const opts = {
    opts: Object.assign({
      'build-from-source': false,
      'update-binary': true,
      retries: 3,
      retry_delay: 5
    }, retryOpts)
  };

  const appDir = path.join(projectRoot, 'test', 'app1');
  process.chdir(appDir);
  opts.package_json = JSON.parse(fs.readFileSync('./package.json'));
  opts.package_json.binary.host = origin;
  return opts;
}

test('retries a 500 and succeeds on the second attempt', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(500, 'Internal Server Error');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ifError(err, 'install should succeed after retrying the 500');
    t.equal(pendingCount(), 0, 'both the failed and the successful request were made');

    teardownMockAgent();
    t.end();
  });
});

test('retries repeatedly while the host returns 503', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(503, 'Service Unavailable');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(503, 'Service Unavailable');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts({ retries: 3 }), [], (err) => {
    t.ifError(err, 'install should succeed on the third attempt');
    t.equal(pendingCount(), 0, 'all three requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('retries a 504 gateway timeout', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(504, 'Gateway Time-out');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ifError(err, 'install should succeed after retrying the 504');
    t.equal(pendingCount(), 0, 'both requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('gives up after exhausting retries and reports the status code', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(500, 'Internal Server Error');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(500, 'Internal Server Error');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(500, 'Internal Server Error');

  install(buildOpts({ retries: 2 }), [], (err) => {
    t.ok(err, 'install should fail once retries are exhausted');
    t.equal(err.statusCode, 500, 'error should carry statusCode for print_fallback_error');
    t.ok(err.message.includes('500'), 'error message should mention the status');
    t.equal(pendingCount(), 0, 'exactly three attempts were made');

    teardownMockAgent();
    t.end();
  });
});

test('reports statusCode on an exhausted 504, for the fallback diagnostic', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(504, 'Gateway Time-out');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(504, 'Gateway Time-out');

  install(buildOpts({ retries: 1 }), [], (err) => {
    t.ok(err, 'install should fail');
    t.equal(err.statusCode, 504, 'error should carry the 504 status code');
    t.equal(pendingCount(), 0, 'both attempts were made');

    teardownMockAgent();
    t.end();
  });
});

test('retries a 429 rate limit response', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(429, 'Too Many Requests');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ifError(err, 'install should succeed after retrying the 429');
    t.equal(pendingCount(), 0, 'both requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('does not retry a 404', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(404, 'Not Found');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ok(err, 'install should fail on 404');
    t.equal(err.statusCode, 404, 'error should carry the 404 status code');
    t.equal(pendingCount(), 1, 'the 404 request was made and no second request was attempted');

    teardownMockAgent();
    t.end();
  });
});

test('does not retry a 403, leaving the authenticated path to handle it', (t) => {
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.node_pre_gyp_mock_s3;

  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(403, 'Forbidden');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(403, 'Forbidden');

  install(buildOpts({ retries: 3 }), [], (err) => {
    t.ok(err, 'install should fail without credentials');
    t.equal(err.statusCode, 403, 'error should carry the 403 status code');
    t.ok(err.message.includes('AWS credentials not found'), 'should route to the authenticated path');
    t.equal(pendingCount(), 1, 'the 403 request was made and the 403 was not retried');

    teardownMockAgent();
    t.end();
  });
});

test('retries a network error carrying a transient code', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' })
    .replyWithError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ifError(err, 'install should succeed after retrying the reset connection');
    t.equal(pendingCount(), 0, 'both requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('retries a bare socket hang up with no error code', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).replyWithError(new Error('socket hang up'));
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ifError(err, 'install should succeed after retrying the hang up');
    t.equal(pendingCount(), 0, 'both requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('does not retry ENOTFOUND', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' })
    .replyWithError(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts(), [], (err) => {
    t.ok(err, 'install should fail on a DNS miss');
    t.equal(pendingCount(), 1, 'the failing request was made and no second request was attempted');

    teardownMockAgent();
    t.end();
  });
});

test('retries a request that exceeds the per-attempt timeout', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64')).delay(200);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts({ timeout: 20 }), [], (err) => {
    t.ifError(err, 'install should succeed after the slow attempt times out');
    t.equal(pendingCount(), 0, 'both requests were made');

    teardownMockAgent();
    t.end();
  });
});

test('retries: 0 disables retrying', (t) => {
  const pool = setupMockAgent(origin);
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(500, 'Internal Server Error');
  pool.intercept({ path: tarballPath(), method: 'GET' }).reply(200, Buffer.from(targz, 'base64'));

  install(buildOpts({ retries: 0 }), [], (err) => {
    t.ok(err, 'install should fail immediately');
    t.equal(err.statusCode, 500, 'error should carry the 500 status code');
    t.equal(pendingCount(), 1, 'the failing request was made and no retry was attempted');

    teardownMockAgent();
    t.end();
  });
});

test('is_retryable_status matches the retry decision table', (t) => {
  [429, 500, 502, 503, 504, 599].forEach((status) => {
    t.ok(is_retryable_status(status), `${status} should be retryable`);
  });
  [200, 301, 400, 401, 403, 404, 410, 418].forEach((status) => {
    t.notOk(is_retryable_status(status), `${status} should not be retryable`);
  });
  t.end();
});

test('is_retryable_error matches the retry decision table', (t) => {
  ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']
    .forEach((code) => {
      t.ok(is_retryable_error({ code }), `${code} should be retryable`);
    });

  t.notOk(is_retryable_error({ code: 'ENOTFOUND' }), 'ENOTFOUND should not be retryable');
  t.notOk(is_retryable_error(null), 'a missing error should not be retryable');
  t.notOk(is_retryable_error({ name: 'AbortError' }), 'a deliberate abort should not be retryable');
  t.notOk(is_retryable_error(new Error('something else entirely')), 'an unknown error should not be retryable');
  t.ok(is_retryable_error({ name: 'TimeoutError' }), 'a per-attempt timeout should be retryable');
  t.ok(is_retryable_error({ cause: { code: 'ECONNRESET' } }), 'an undici-wrapped network error should be retryable');
  t.ok(is_retryable_error({ cause: { message: 'socket hang up' } }), 'a wrapped socket hang up should be retryable');
  t.ok(is_retryable_error(new Error('socket hang up')), 'a socket hang up should be retryable');
  t.ok(is_retryable_error({ message: 'Proxy response (503) !== 200 when HTTP Tunneling' }), 'a transient proxy CONNECT failure should be retryable');
  t.notOk(is_retryable_error({ message: 'Proxy response (407) !== 200 when HTTP Tunneling' }), 'a permanent proxy CONNECT failure should not be retryable');
  t.ok(is_retryable_error({ cause: { message: 'Proxy response (502) !== 200 when HTTP Tunneling' } }), 'a wrapped transient proxy CONNECT failure should be retryable');
  t.ok(is_retryable_error(nestedProxyError(503)), 'a deeply nested transient proxy failure should be retryable');
  t.notOk(is_retryable_error(nestedProxyError(407)), 'a deeply nested permanent proxy failure should not be retryable');
  t.end();
});

test('format_fetch_error folds the cause into the message', (t) => {
  const wrapped = new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  });
  t.equal(format_fetch_error(wrapped), 'fetch failed (ECONNRESET: read ECONNRESET)', 'the cause code and message are appended');
  t.equal(format_fetch_error(new Error('response status 404 Not Found')), 'response status 404 Not Found', 'an error without a cause is unchanged');
  t.equal(format_fetch_error(nestedProxyError(503)),
    'fetch failed (UND_ERR_ABORTED: Proxy response (503) !== 200 when HTTP Tunneling)',
    'the deepest cause is folded in when the error nests two levels deep');
  t.end();
});

test('resolve_retry_opts falls back to defaults', (t) => {
  t.deepEqual(resolve_retry_opts({}), {
    retries: DEFAULT_RETRIES,
    retryDelay: DEFAULT_RETRY_DELAY,
    timeout: DEFAULT_TIMEOUT
  }, 'an empty opts object yields the defaults');

  t.deepEqual(resolve_retry_opts({ retries: 5, retry_delay: 10, timeout: 99 }), {
    retries: 5,
    retryDelay: 10,
    timeout: 99
  }, 'explicit options win');

  t.deepEqual(resolve_retry_opts({ node_pre_gyp_retries: '4', node_pre_gyp_timeout: '50' }), {
    retries: 4,
    retryDelay: DEFAULT_RETRY_DELAY,
    timeout: 50
  }, 'npm-style string config is parsed');

  t.equal(resolve_retry_opts({ retries: 0 }).retries, 0, 'zero retries is honoured as a disable');
  t.end();
});

test('resolve_retry_opts rejects malformed config rather than producing NaN', (t) => {
  const malformed = resolve_retry_opts({ retries: 'lots', retry_delay: 'soon', timeout: 'never' });
  t.equal(malformed.retries, DEFAULT_RETRIES, 'unparseable retries falls back to the default');
  t.equal(malformed.retryDelay, DEFAULT_RETRY_DELAY, 'unparseable delay falls back to the default');
  t.equal(malformed.timeout, DEFAULT_TIMEOUT, 'unparseable timeout falls back to the default, not 0');

  const negative = resolve_retry_opts({ retries: -1, retry_delay: -1, timeout: -1 });
  t.equal(negative.retries, DEFAULT_RETRIES, 'negative retries falls back to the default');
  t.equal(negative.retryDelay, DEFAULT_RETRY_DELAY, 'negative delay falls back to the default');
  t.equal(negative.timeout, DEFAULT_TIMEOUT, 'negative timeout falls back to the default');
  t.end();
});

test('backoff_delay grows exponentially and stays within its ceiling', (t) => {
  for (let attempt = 0; attempt < 6; attempt++) {
    const ceiling = Math.min(1000 * Math.pow(2, attempt), MAX_RETRY_DELAY);
    const samples = Array.from({ length: 200 }, () => backoff_delay(attempt, 1000));
    const outOfRange = samples.filter((delay) => delay < 0 || delay >= ceiling);
    t.equal(outOfRange.length, 0, `attempt ${attempt}: all samples within [0, ${ceiling})`);
    t.ok(Math.max(...samples) > ceiling / 4, `attempt ${attempt}: jitter reaches the upper part of the range`);
  }

  const capped = Array.from({ length: 200 }, () => backoff_delay(100, 1000));
  t.ok(Math.max(...capped) <= MAX_RETRY_DELAY, 'a large attempt count stays capped');
  t.end();
});
