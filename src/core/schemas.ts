import { z } from "zod";
import { MAX_TASK_ATTEMPTS, MAX_TASK_INPUT_BYTES, MAX_TASKS_PER_WORKFLOW } from "./states.js";

const runAtSchema = z.iso.datetime({ offset: true });

const taskInputSchema = z
  .unknown()
  .refine(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value),
    { message: "input must be a JSON object" },
  )
  .refine((value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_TASK_INPUT_BYTES, {
    message: "input exceeds 64 KiB",
  });

const taskDefinitionSchema = z.object({
  name: z.string().min(1),
  key: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().max(86_400_000).optional(),
  runAt: runAtSchema.optional(),
  input: taskInputSchema.optional(),
  maxAttempts: z.number().int().min(1).max(MAX_TASK_ATTEMPTS).optional(),
});

export const createWorkflowBodySchema = z.object({
  name: z.string().min(1),
  runAt: runAtSchema.optional(),
  tasks: z.array(taskDefinitionSchema).min(1).max(MAX_TASKS_PER_WORKFLOW),
});

export type CreateWorkflowBody = z.infer<typeof createWorkflowBodySchema>;