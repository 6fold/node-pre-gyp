'use strict';

module.exports = exports = install;

exports.usage = 'Attempts to install pre-built binary for module';

const fs = require('fs');
const path = require('path');
const log = require('./util/log.js');
const existsAsync = fs.exists || path.exists;
const versioning = require('./util/versioning.js');
const napi = require('./util/napi.js');
const s3_setup = require('./util/s3_setup.js');
const url = require('url');
// for fetching binaries
const { Readable } = require('stream');
const { fetch, ProxyAgent, Pool, Agent, MockAgent, getGlobalDispatcher } = require('undici');
const tar = require('tar');

let npgVersion = 'unknown';
try {
  // Read own package.json to get the current node-pre-pyp version.
  const ownPackageJSON = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
  npgVersion = JSON.parse(ownPackageJSON).version;
} catch {
  // do nothing
}

const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30000;
const DEFAULT_TIMEOUT = 30000;

/**
 * Network error codes worth retrying. undici rejects failed requests with a TypeError whose `cause` carries the
 * underlying system error and its `code`. ENOTFOUND is deliberately excluded: a DNS miss is almost always a
 * misconfigured binary.host, so retrying it only delays the fallback-to-build. EAI_AGAIN is included because it is
 * explicitly a temporary failure. UND_ERR_SOCKET covers a socket that died mid-response. UND_ERR_CONNECT_TIMEOUT
 * covers undici's default 10s connect-phase timeout, which is independent of the per-attempt --timeout: under
 * node-fetch a slow handshake surfaced as a request-timeout or an OS ETIMEDOUT, both retryable.
 */
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT'
]);

/**
 * Determines whether an HTTP status is worth retrying. 429 is rate limiting and 5xx is server-side, both transient.
 *
 * @param {number} status HTTP status code from the response.
 * @returns {boolean} True if the request should be retried.
 */
function is_retryable_status(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Walks an error's `cause` chain. undici can nest the useful error several levels below the rejection
 * (a failed proxy CONNECT puts it two levels down), so retry and formatting logic must not stop at
 * `err.cause`.
 *
 * @param {Error} err Error to start from.
 * @returns {Error[]} The error and every error reachable through `cause`, in order; cycle-guarded.
 */
function error_chain(err) {
  const chain = [];
  for (let e = err; e && !chain.includes(e); e = e.cause) chain.push(e);
  return chain;
}

/**
 * Determines whether a thrown request error is transient. Matches the per-attempt timeout (a DOMException named
 * TimeoutError), the known transient system codes anywhere in the `cause` chain, a bare socket hangup in the
 * chain (which can surface with no usable code), and a proxy CONNECT failure with a transient status.
 *
 * @param {Error} err Error thrown by fetch, typically a TypeError wrapping the system error in `cause`.
 * @returns {boolean} True if the request should be retried.
 */
function is_retryable_error(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  if (err.name === 'TimeoutError') return true;
  // undici nests the useful part of a failed proxy CONNECT two levels below the rejection (TypeError ->
  // "Request was cancelled." -> AbortError carrying "Proxy response (NNN)"), so every check walks the whole
  // chain instead of stopping at `cause`.
  for (const e of error_chain(err)) {
    if (RETRYABLE_NETWORK_CODES.has(e.code)) return true;
    if (typeof e.message !== 'string') continue;
    if (e.message.includes('socket hang up')) return true;
    // undici's ProxyAgent reports a failed CONNECT as "Proxy response (503) !== 200 when HTTP Tunneling"; retry
    // transient proxy statuses the same way transient response statuses are retried.
    const proxyMatch = e.message.match(/Proxy response \((\d{3})\)/);
    if (proxyMatch && is_retryable_status(Number(proxyMatch[1]))) return true;
  }
  return false;
}

/**
 * Folds the underlying system error into a single message for retry logs and fallback diagnostics. undici rejects
 * failed requests with a bare `TypeError: fetch failed` and keeps the real error and its code deeper in the
 * `cause` chain, so the bare message alone tells the user nothing about why the download failed.
 *
 * @param {Error} err Error thrown by fetch, possibly with the real error somewhere in its `cause` chain.
 * @returns {string} The message, with the cause's code and message appended when available.
 */
function format_fetch_error(err) {
  // Fold in the deepest cause: a failed proxy CONNECT nests the useful error two levels below the rejection,
  // and the shallow cause ("Request was cancelled.") says nothing about why the download failed.
  const cause = error_chain(err).slice(1).pop();
  if (cause && (cause.code || cause.message)) {
    const detail = cause.code ? `${cause.code}: ${cause.message}` : cause.message;
    return `${err.message} (${detail})`;
  }
  return err.message;
}

/**
 * Calculates an exponential backoff delay using full jitter, so the sleep is uniform in [0, base * 2^attempt] up to
 * MAX_RETRY_DELAY.
 *
 * @param {number} attempt Zero-based index of the retry about to be made.
 * @param {number} baseDelay Base delay in milliseconds.
 * @returns {number} Delay in milliseconds to wait before the next attempt.
 */
function backoff_delay(attempt, baseDelay) {
  const ceiling = Math.min(baseDelay * Math.pow(2, attempt), MAX_RETRY_DELAY);
  return Math.floor(Math.random() * ceiling);
}

/**
 * Promisified setTimeout.
 *
 * @param {number} ms Milliseconds to wait.
 * @returns {Promise<void>} Resolves once the delay has elapsed.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves download retry settings, mirroring how proxy and cafile are sourced: an explicit option wins, then the
 * npm-inherited config, then the default.
 *
 * Values arriving from npm_config_* are arbitrary strings, so each is range-checked after parsing. An unparseable or
 * negative value falls back to its default. Note that 0 is meaningful and is honoured for all three: no retries, no
 * backoff, and no timeout.
 *
 * @param {Object} opts Options object as built by versioning.evaluate and topped up by install().
 * @returns {{retries: number, retryDelay: number, timeout: number}} Validated retry settings.
 */
function resolve_retry_opts(opts) {
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');

  const rawRetries = pick(opts.retries, opts.node_pre_gyp_retries, process.env.node_pre_gyp_retries);
  const rawDelay = pick(opts.retry_delay, opts.node_pre_gyp_retry_delay, process.env.node_pre_gyp_retry_delay);
  const rawTimeout = pick(opts.timeout, opts.node_pre_gyp_timeout, process.env.node_pre_gyp_timeout);

  let retries = rawRetries === undefined ? DEFAULT_RETRIES : parseInt(rawRetries, 10);
  let retryDelay = rawDelay === undefined ? DEFAULT_RETRY_DELAY : parseInt(rawDelay, 10);
  let timeout = rawTimeout === undefined ? DEFAULT_TIMEOUT : parseInt(rawTimeout, 10);

  if (!Number.isFinite(retries) || retries < 0) retries = DEFAULT_RETRIES;
  if (!Number.isFinite(retryDelay) || retryDelay < 0) retryDelay = DEFAULT_RETRY_DELAY;
  if (!Number.isFinite(timeout) || timeout < 0) timeout = DEFAULT_TIMEOUT;

  return { retries, retryDelay, timeout };
}

/**
 * Performs the binary download request with bounded retries and exponential backoff.
 *
 * Only the request and its status are retried, never the body stream: once the response is handed back and piped into
 * tar, partial files exist on disk and a second attempt would extract over a half-written tree. See place_binary.
 *
 * @param {string} sanitized URL to download from.
 * @param {Object} fetchOpts The {dispatcher, timeoutMs} pair: the undici dispatcher to route through, and the
 *   per-attempt request timeout in milliseconds (0 disables it).
 * @param {{retries: number, retryDelay: number}} retryOpts Retry settings from resolve_retry_opts.
 * @returns {Promise<Object>} Resolves with the undici Response.
 * @throws {Error} The last error encountered once attempts are exhausted; carries statusCode for HTTP failures.
 */
async function fetch_with_retry(sanitized, fetchOpts, retryOpts) {
  const { retries, retryDelay } = retryOpts;
  const { dispatcher, timeoutMs } = fetchOpts;
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const delay = backoff_delay(attempt - 1, retryDelay);
      log.warn('install',
        `retrying download (attempt ${attempt + 1}/${retries + 1}) in ${delay}ms: ${lastError}`);
      await sleep(delay);
    }

    // A fresh controller per attempt: a shared one would abort every retry that starts after the backoff delay. The
    // timer is cleared once headers arrive, so the timeout covers the request itself and a slow but progressing body
    // is never killed mid-stream.
    const controller = new AbortController();
    const timer = timeoutMs > 0
      ? setTimeout(() => controller.abort(new DOMException(`request timed out after ${timeoutMs}ms: ${sanitized}`, 'TimeoutError')), timeoutMs)
      : undefined;

    let res;
    try {
      res = await fetch(sanitized, { dispatcher, signal: controller.signal });
    } catch (e) {
      clearTimeout(timer);
      if (attempt < retries && is_retryable_error(e)) {
        lastError = format_fetch_error(e);
        continue;
      }
      throw e;
    }
    clearTimeout(timer);

    if (res.ok || !is_retryable_status(res.status)) {
      return res;
    }

    // undici keeps the connection checked out until the body is consumed, so cancel it before retrying.
    if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});

    lastError = `response status ${res.status} ${res.statusText}`;
    if (attempt >= retries) {
      const err = new Error(`response status ${res.status} ${res.statusText} on ${sanitized}`);
      err.statusCode = res.status;
      throw err;
    }
  }

  // Unreachable: every path above either returns or throws. Guards against a future edit breaking that invariant.
  throw new Error(`download failed after ${retries + 1} attempts: ${lastError}`);
}

function place_binary_authenticated(opts, targetDir, callback) {
  log.info('install', 'Attempting authenticated S3 download');

  // Check if AWS credentials are available
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    const err = new Error('Binary is private but AWS credentials not found. Please configure AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables, or use --fallback-to-build to compile from source.');
    err.statusCode = 403;
    return callback(err);
  }

  try {
    const config = s3_setup.detect(opts);
    const s3 = s3_setup.get_s3(config);
    const key_name = url.resolve(config.prefix, opts.package_name);

    log.info('install', 'Downloading from S3:', config.bucket, key_name);

    const s3_opts = {
      Bucket: config.bucket,
      Key: key_name
    };

    s3.getObject(s3_opts, (err, data) => {
      if (err) {
        log.error('install', 'Authenticated S3 download failed:', err.message);
        return callback(err);
      }

      log.info('install', 'Authenticated download successful, extracting...');

      const dataStream = Readable.from(data.Body);

      let extractions = 0;
      const countExtractions = (entry) => {
        extractions += 1;
        log.info('install', `unpacking ${entry.path}`);
      };

      extract(dataStream, targetDir, countExtractions)
        .then(() => {
          log.info('install', `extracted file count: ${extractions}`);
          callback();
        }, callback);
    });
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && e.message.includes('@aws-sdk/client-s3')) {
      const err = new Error('Binary is private and requires @aws-sdk/client-s3 for authenticated download. Please run: npm install @aws-sdk/client-s3');
      err.statusCode = 403;
      return callback(err);
    }
    log.error('install', 'Error setting up authenticated download:', e.message);
    callback(e);
  }
}

function place_binary(uri, targetDir, opts, callback) {
  log.log('GET', uri);

  // Try getting version info from the currently running npm.
  const envVersionInfo = process.env.npm_config_user_agent ||
        'node ' + process.version;

  const sanitized = uri.replaceAll('+', '%2B');
  const requestOpts = {
    uri: sanitized,
    headers: {
      'User-Agent': 'node-pre-gyp (v' + npgVersion + ', ' + envVersionInfo + ')'
    },
    follow_max: 10
  };

  if (opts.cafile) {
    try {
      requestOpts.ca = fs.readFileSync(opts.cafile);
    } catch (e) {
      return callback(e);
    }
  } else if (opts.ca) {
    requestOpts.ca = opts.ca;
  }

  const proxyUrl = opts.proxy ||
                    process.env.http_proxy ||
                    process.env.HTTP_PROXY ||
                    process.env.npm_config_proxy;
  const retryOpts = resolve_retry_opts(opts);

  // undici caps connects at 10s and headers at 300s by default; both are dispatcher-level options, so align them
  // with --timeout (0 disables both, matching node-fetch's OS-only behavior). Tests swap the global dispatcher to
  // a MockAgent; an explicit agent here would bypass it, so only create one outside tests.
  const connectTimeout = retryOpts.timeout > 0 ? retryOpts.timeout : 0;
  let dispatcher;
  if (proxyUrl) {
    // A proxied download has three cap-governed phases: TCP+TLS to the proxy (proxyTls/requestTls connectors,
    // 10s default), the wait for the proxy's CONNECT response (the proxy client), and the target's response
    // headers over the tunnel (headersTimeout on the constructor options, which the internal Agent spreads onto
    // every tunneled client). connectTimeout is moot on the tunneled path (its connector is the tunnel function,
    // not buildConnector) but is kept for symmetry with the direct path. fetch_with_retry's timeoutMs stays the
    // overall bound, so 0 here means "no cap until --timeout aborts", matching master's node-fetch behavior.
    dispatcher = new ProxyAgent({
      uri: proxyUrl,
      connectTimeout,
      headersTimeout: 0,
      proxyTls: { timeout: connectTimeout },
      requestTls: { timeout: connectTimeout },
      // The clientFactory result is the proxy client itself (this[kClient]); Pool(origin, opts) is undici's
      // documented factory shape, and clientOpts carries the proxy connector.
      clientFactory: (originUrl, clientOpts) => new Pool(originUrl, { ...clientOpts, headersTimeout: 0 })
    });
    log.log('download', `proxy agent configured using: "${proxyUrl}"`);
  } else if (!(getGlobalDispatcher() instanceof MockAgent)) {
    dispatcher = new Agent({ connectTimeout, headersTimeout: 0 });
  }

  // The timeout covers the response headers only because the body is piped rather than buffered, so a slow but
  // progressing tarball download is never killed mid-stream. Calling res.buffer()/text() here would change that.
  fetch_with_retry(sanitized, { dispatcher, timeoutMs: retryOpts.timeout }, retryOpts)
    .then((res) => {
      if (!res.ok) {
        // If we get 403 Forbidden, the binary might be private - try authenticated download
        if (res.status === 403) {
          log.info('install', 'Received 403 Forbidden - attempting authenticated download');
          // Call place_binary_authenticated and return a special marker
          // to prevent the promise chain from calling callback again
          place_binary_authenticated(opts, targetDir, callback);
          return { authenticated: true };
        }
        const err = new Error(`response status ${res.status} ${res.statusText} on ${sanitized}`);
        // print_fallback_error branches on statusCode for its "Tried to download(N)" diagnostic.
        err.statusCode = res.status;
        throw err;
      }

      // Committed from here: the body streams into tar, so a mid-stream failure leaves partial files in
      // targetDir and is not safe to retry without extracting to a temp dir first.
      let extractions = 0;
      const countExtractions = (entry) => {
        extractions += 1;
        log.info('install', `unpacking ${entry.path}`);
      };

      // tar 8 accepts web ReadableStreams directly, so no Readable.fromWeb conversion is needed.
      return extract(res.body, targetDir, countExtractions)
        .then(() => `extracted file count: ${extractions}`);
    })
    .then((text) => {
      // The body is fully consumed (or the 403 response abandoned) by now, so the dispatcher's pooled
      // keep-alive sockets are idle: close them here or the process lingers until keepAliveTimeout expires —
      // and against a silent proxy (headersTimeout 0) it never would.
      if (dispatcher) dispatcher.destroy().catch(() => {});
      if (text && text.authenticated) {
        return; // Don't call callback - place_binary_authenticated will handle it
      }
      log.info(text);
      callback();
    })
    .catch((e) => {
      // Failed requests leave their sockets checked out (a 403/404 body that was never consumed, or a tunnel
      // socket stuck on a silent proxy); close them so the process can exit.
      if (dispatcher) dispatcher.destroy().catch(() => {});
      // fetch_with_retry rethrows the raw undici TypeError ("fetch failed") with the system error on `cause`; fold
      // it into the message so installs without --fallback-to-build still see why the download failed. HTTP status
      // errors carry statusCode and their own context already.
      const err = e.statusCode === undefined && e.cause
        ? new Error(`download ${sanitized} failed: ${format_fetch_error(e)}`, { cause: e.cause })
        : e;
      log.error(`install ${err.message}`);
      callback(err);
    });
}

function extract(input, to, onEntry) {
  return fs.promises.mkdir(to, { recursive: true }).then(() => tar.extract({
    input,
    cwd: to,
    strip: 1,
    onEntry
  }));
}

function extract_from_local(from, targetDir, callback) {
  if (!fs.existsSync(from)) {
    return callback(new Error('Cannot find file ' + from));
  }
  log.info('Found local file to extract from ' + from);

  // extract helpers
  let extractCount = 0;
  function countExtractions(entry) {
    extractCount += 1;
    log.info('install', 'unpacking ' + entry.path);
  }
  function afterExtract() {
    if (extractCount === 0) {
      return callback(new Error('There was a fatal problem while extracting the tarball'));
    }
    log.info('tarball', 'done parsing tarball');
    callback();
  }

  extract(fs.createReadStream(from), targetDir, countExtractions)
    .then(() => afterExtract(), callback);
}

function do_build(gyp, argv, callback) {
  const args = ['rebuild'].concat(argv);
  gyp.todo.push({ name: 'build', args: args });
  process.nextTick(callback);
}

function print_fallback_error(err, opts, package_json) {
  const fallback_message = ' (falling back to source compile with node-gyp)';
  let full_message;
  if (err.statusCode !== undefined) {
    // If we got a network response it but failed to download
    // it means remote binaries are not available, so let's try to help
    // the user/developer with the info to debug why
    full_message = 'Pre-built binaries not found for ' + package_json.name + '@' + package_json.version;
    full_message += ' and ' + opts.runtime + '@' + (opts.target || process.versions.node) + ' (' + opts.node_abi + ' ABI, ' + opts.libc + ')';
    full_message += fallback_message;
    log.warn('Tried to download(' + err.statusCode + '): ' + opts.hosted_tarball);
    log.warn(full_message);
    log.error(err.message);
  } else {
    // If we do not have a statusCode that means an unexpected error
    // happened and prevented an http response, so we output the exact error
    full_message = 'Pre-built binaries not installable for ' + package_json.name + '@' + package_json.version;
    full_message += ' and ' + opts.runtime + '@' + (opts.target || process.versions.node) + ' (' + opts.node_abi + ' ABI, ' + opts.libc + ')';
    full_message += fallback_message;
    log.warn(full_message);
    log.warn('Hit error ' + err.message);
  }
}

//
// install
//
function install(gyp, argv, callback) {
  const package_json = gyp.package_json;
  const napi_build_version = napi.get_napi_build_version_from_command_args(argv);
  const source_build = gyp.opts['build-from-source'] || gyp.opts.build_from_source;
  const update_binary = gyp.opts['update-binary'] || gyp.opts.update_binary;
  const should_do_source_build = source_build === package_json.name || (source_build === true || source_build === 'true');
  if (should_do_source_build) {
    log.info('build', 'requesting source compile');
    return do_build(gyp, argv, callback);
  } else {
    const fallback_to_build = gyp.opts['fallback-to-build'] || gyp.opts.fallback_to_build;
    let should_do_fallback_build = fallback_to_build === package_json.name || (fallback_to_build === true || fallback_to_build === 'true');
    // but allow override from npm
    if (process.env.npm_config_argv) {
      const cooked = JSON.parse(process.env.npm_config_argv).cooked;
      const match = cooked.indexOf('--fallback-to-build');
      if (match > -1 && cooked.length > match && cooked[match + 1] === 'false') {
        should_do_fallback_build = false;
        log.info('install', 'Build fallback disabled via npm flag: --fallback-to-build=false');
      }
    }
    let opts;
    try {
      opts = versioning.evaluate(package_json, gyp.opts, napi_build_version);
    } catch (err) {
      return callback(err);
    }

    opts.ca = gyp.opts.ca;
    opts.cafile = gyp.opts.cafile;
    // versioning.evaluate() builds a fresh opts object and drops anything it does not read, so these must be
    // copied across explicitly or the flags silently become no-ops.
    opts.retries = gyp.opts.retries;
    opts.retry_delay = gyp.opts.retry_delay;
    opts.timeout = gyp.opts.timeout;
    opts.node_pre_gyp_retries = gyp.opts.node_pre_gyp_retries;
    opts.node_pre_gyp_retry_delay = gyp.opts.node_pre_gyp_retry_delay;
    opts.node_pre_gyp_timeout = gyp.opts.node_pre_gyp_timeout;

    const from = opts.hosted_tarball;
    const to = opts.module_path;
    const binary_module = path.join(to, opts.module_name + '.node');
    existsAsync(binary_module, (found) => {
      if (!update_binary) {
        if (found) {
          console.log('[' + package_json.name + '] Success: "' + binary_module + '" already installed');
          console.log('Pass --update-binary to reinstall or --build-from-source to recompile');
          return callback();
        }
        log.info('check', 'checked for "' + binary_module + '" (not found)');
      }

      fs.promises.mkdir(to, { recursive: true }).then(() => {
        const fileName = from.startsWith('file://') && from.slice('file://'.length);
        if (fileName) {
          extract_from_local(fileName, to, after_place);
        } else {
          place_binary(from, to, opts, after_place);
        }
      }).catch((err) => {
        after_place(err);
      });

      function after_place(err) {
        if (err && should_do_fallback_build) {
          print_fallback_error(err, opts, package_json);
          return do_build(gyp, argv, callback);
        } else if (err) {
          return callback(err);
        } else {
          console.log('[' + package_json.name + '] Success: "' + binary_module + '" is installed via remote');
          return callback();
        }
      }
    });
  }
}

// setting an environment variable: node_pre_gyp_mock_s3 to any value
// enables intercepting outgoing http requests to s3 (using an undici MockAgent) and
// serving them from a mocked S3 file system (using mock-aws-s3)
if (process.env.node_pre_gyp_mock_s3) {
  require('./mock/http')();
}

/**
 * Helpers exposed for testing: pure retry-decision-table functions, plus place_binary so end-to-end tests can drive
 * the fetch path directly (the install() harness would force an https origin). Not part of the public API.
 */
module.exports.__test = {
  place_binary,
  resolve_retry_opts,
  is_retryable_status,
  is_retryable_error,
  format_fetch_error,
  backoff_delay,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_DELAY,
  DEFAULT_TIMEOUT,
  MAX_RETRY_DELAY
};
