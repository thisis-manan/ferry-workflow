import { z } from "zod";
import { MAX_TASKS_PER_WORKFLOW } from "./states.js";

const runAtSchema = z.iso.datetime({ offset: true });

const taskDefinitionSchema = z.object({
  name: z.string().min(1),
  key: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().max(86_400_000).optional(),
  runAt: runAtSchema.optional(),
});

export const createWorkflowBodySchema = z.object({
  name: z.string().min(1),
  runAt: runAtSchema.optional(),
  tasks: z.array(taskDefinitionSchema).min(1).max(MAX_TASKS_PER_WORKFLOW),
});

export type CreateWorkflowBody = z.infer<typeof createWorkflowBodySchema>;