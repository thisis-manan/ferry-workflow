import { expect, test } from "vitest";
import { getHandler, registerHandler, UnknownHandlerError } from "../../src/worker/handlers.js";

const ctx = {
  taskId: 1,
  workflowId: 1,
  workerId: "worker-1",
  key: "welcome",
  input: {},
  attempts: 1,
  idempotencyKey: "1:welcome",
};

test("send-email returns the recipient when the signal is live", async () => {
  const send = getHandler("send-email");
  await expect(send({ ...ctx, signal: new AbortController().signal })).resolves.toEqual({
    kind: "email",
    recipient: "1:welcome",
  });
});

test("send-email rejects when the signal is already aborted", async () => {
  const send = getHandler("send-email");
  const signal = AbortSignal.abort();
  await expect(send({ ...ctx, signal })).rejects.toThrow("task timed out");
});

test("registerHandler makes a name runnable and can replace it", async () => {
  registerHandler("ping", async () => ({ kind: "email", recipient: "first" }));
  const first = getHandler("ping");
  await expect(first({ ...ctx, signal: new AbortController().signal })).resolves.toEqual({
    kind: "email",
    recipient: "first",
  });

  registerHandler("ping", async () => ({ kind: "email", recipient: "second" }));
  const second = getHandler("ping");
  await expect(second({ ...ctx, signal: new AbortController().signal })).resolves.toEqual({
    kind: "email",
    recipient: "second",
  });
});

test("registerHandler rejects an empty name", () => {
  expect(() => registerHandler("", async () => {})).toThrow(/handler name/);
});

test("an unregistered name is still unknown", () => {
  expect(() => getHandler("not-registered")).toThrow(UnknownHandlerError);
});
