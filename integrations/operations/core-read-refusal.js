'use strict';

// Only wrap reads that must finish before the first delivery or write attempt.
// An identical network error later in the run can mean a lost acknowledgement.
class CoreReadRefusal extends Error {}

async function readBeforeEffects(read) {
  try {
    return await read();
  } catch (cause) {
    throw new CoreReadRefusal(cause.message, { cause });
  }
}

function failureExitCode(error) {
  return error instanceof CoreReadRefusal ? 2 : 1;
}

module.exports = { readBeforeEffects, failureExitCode };
