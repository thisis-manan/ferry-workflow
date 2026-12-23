import { timingSafeEqual } from "node:crypto";
import express from "express";
import { JSON_BODY_LIMIT } from "../core/states.js";
import { pool } from "../db/pool.js";
import { deadLetterRouter } from "./routes/deadLetter.js";
import { tasksRouter } from "./routes/tasks.js";
import { workflowsRouter } from "./routes/workflows.js";

function tokenMatches(got: string, expected: string): boolean {
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireApiToken(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  const expected = process.env.API_TOKEN;
  const header = req.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (
    !expected ||
    scheme?.toLowerCase() !== "bearer" ||
    !token ||
    !tokenMatches(token, expected)
  ) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  app.get("/health", async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  });

  app.use(requireApiToken);
  app.use("/workflows", workflowsRouter);
  app.use("/tasks", tasksRouter);
  app.use("/dead-letter", deadLetterRouter);

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (
        err &&
        typeof err === "object" &&
        "type" in err &&
        err.type === "entity.too.large"
      ) {
        res.status(413).json({ error: "payload_too_large" });
        return;
      }
      console.error(err);
      res.status(500).json({ error: "internal_error" });
    },
  );

  return app;
}