// Synchronous pure exports share one JSON-lines driver per isolated test
// process. Stateful hooks and actual clients still use separate processes.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { workerData } from "node:worker_threads";

const { port, signal, binary, flags } = workerData;
const driver = spawn(binary, flags, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
function reply(message) {
  port.postMessage(message);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}
createInterface({ input: driver.stdout }).on("line", line => reply({ line }));
driver.on("error", err => reply({ error: err.message }));
driver.stdin.on("error", err => reply({ error: err.message }));
let closing = false;
driver.on("close", code => {
  if (closing && code === 0) return;
  const error = "Go driver exited " + code;
  reply({ error });
  throw new Error(error);
});
port.on("message", input => driver.stdin.write(input + "\n"));
port.on("close", () => {
  closing = true;
  driver.stdin.end();
});
