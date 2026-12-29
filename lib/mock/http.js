'use strict';

module.exports = exports = http_mock;

const fs = require('fs');
const path = require('path');
const { MockAgent, setGlobalDispatcher } = require('undici');
const os = require('os');

const log = require('../util/log.js');
log.heading = 'node-pre-gyp'; // differentiate node-pre-gyp's logs from npm's

function http_mock() {
  log.warn('mocking http requests to s3');

  const basePath = `${os.tmpdir()}/mock`;

  // undici fetch does not go through nock, so intercept at the dispatcher level instead. A regex origin matcher
  // shares its dispatches with every concrete s3.us-east-1 host (undici tests non-string matchers against the
  // origin), mirroring nock's catch-all. MockAgent intercepts are one-shot by default, so persist() is the
  // equivalent of nock's persist().
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);

  const pool = agent.get(/([a-z0-9]+[.])*s3[.]us-east-1[.]amazonaws[.]com/);
  pool.intercept({ method: 'GET', path: () => true })
    .reply((opts) => {
      const bucket = 'npg-mock-bucket';
      const mockDir = opts.path.indexOf(bucket) === -1 ? `${basePath}/${bucket}` : basePath;
      const filepath = path.join(mockDir, opts.path.replace(new RegExp('%2B', 'g'), '+'));

      try {
        fs.accessSync(filepath, fs.constants.R_OK);
      } catch (e) {
        return { statusCode: 404, data: 'not found\n' };
      }

      // mock s3 functions write to disk; MockAgent serializes non-Buffer reply
      // data, so read the (small, test-sized) fixture into a Buffer instead of streaming it.
      return { statusCode: 200, data: fs.readFileSync(filepath) };
    })
    .persist();
}
