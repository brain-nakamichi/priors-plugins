'use strict';

const {setTimeout: sleep} = require('node:timers/promises');
const delays = [5, 10, 20];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function shouldRetry(error, attempt) {
  return attempt < delays.length && (error?.code === 'EPERM' || error?.code === 'EBUSY');
}

function retryFileSync(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (!shouldRetry(error, attempt)) throw error;
      Atomics.wait(sleeper, 0, 0, delays[attempt]);
    }
  }
}

async function retryFile(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (!shouldRetry(error, attempt)) throw error;
      await sleep(delays[attempt]);
    }
  }
}

module.exports = {retryFile, retryFileSync};
