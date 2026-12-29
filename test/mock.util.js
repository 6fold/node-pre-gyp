'use strict';

// Shared MockAgent helpers for tape tests. tape runs one process per test file, so swapping the global dispatcher
// per test is safe; each test still sets up and tears down around its case to keep pendingInterceptors() isolated.
// Pattern mirrors sixfold-tm-sync-service's src/tests/mock_agent.ts.

const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = require('undici');

let agent;
let previousDispatcher;

function setupMockAgent(origin) {
  agent = new MockAgent();
  agent.disableNetConnect();
  previousDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(agent);
  return agent.get(origin);
}

function teardownMockAgent() {
  setGlobalDispatcher(previousDispatcher);
  agent.close();
  agent = undefined;
  previousDispatcher = undefined;
}

function pendingCount() {
  return agent.pendingInterceptors().length;
}

module.exports = { setupMockAgent, teardownMockAgent, pendingCount };
