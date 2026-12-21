const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

function runWithRequestContext(initial, fn) {
  return storage.run(initial, fn);
}

function getRequestContext() {
  return storage.getStore() || null;
}

async function runWithoutChangeLog(fn) {
  const current = storage.getStore();
  if (!current) {
    return storage.run({ skipChangeLog: true }, fn);
  }
  const prev = current.skipChangeLog;
  current.skipChangeLog = true;
  try {
    return await fn();
  } finally {
    current.skipChangeLog = prev;
  }
}

module.exports = {
  runWithRequestContext,
  getRequestContext,
  runWithoutChangeLog,
};
