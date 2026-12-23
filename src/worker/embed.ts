// Import this module to register handlers, then call runWorkerLoop.
// Do not import src/worker/index.ts: that file starts the default worker process.
export {
  getHandler,
  registerHandler,
  UnknownHandlerError,
  type TaskContext,
  type TaskHandler,
} from "./handlers.js";
export { runWorkerLoop, type WorkerLoopOptions } from "./worker.js";
export type { TaskEffect } from "../db/queries/effects.js";
export { pool } from "../db/pool.js";
