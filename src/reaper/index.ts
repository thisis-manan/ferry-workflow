import { pool } from "../db/pool.js";
import { runReaperLoop } from "./reaper.js";

const running = { current: true };
const shutdown = new AbortController();

function stop() {
  running.current = false;
  shutdown.abort();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

console.log("Ferry reaper started");
try {
  await runReaperLoop({ running, signal: shutdown.signal });
} finally {
  await pool.end();
}
