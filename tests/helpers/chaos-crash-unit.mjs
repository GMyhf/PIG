// Fault-injection Unit module run inside SubprocessUnitHost's OS child process.
// - input.crashAfterWrite: increments a persistent file counter (simulating a committed
//   non-idempotent side effect) and immediately exits with 137 (simulated native crash).
// - input.delayMs + input.startedFile: marks request start and sleeps so parent can
//   SIGKILL the child mid-flight and exercise crash recovery on read-only work.
import fs from 'node:fs';

function readCount(counterPath) {
  try {
    const n = Number.parseInt(fs.readFileSync(counterPath, 'utf8').trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

async function run(input = {}) {
  const counterPath = input.counterPath;
  if (input.crashAfterWrite === true) {
    if (counterPath) {
      const next = readCount(counterPath) + 1;
      fs.writeFileSync(counterPath, String(next), 'utf8');
    }
    // Simulate a native module crash after the external side effect already committed.
    process.exit(137);
  }

  if (input.startedFile) {
    fs.appendFileSync(input.startedFile, `${process.pid}:${Date.now()}\n`, 'utf8');
  }
  if (typeof input.delayMs === 'number' && input.delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, input.delayMs));
  }

  return {
    ok: true,
    value: counterPath ? readCount(counterPath) : 0,
    pid: process.pid,
  };
}

export { run };
export default { run };
