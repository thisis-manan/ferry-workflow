export const TASK_STATUSES = ["pending", "running", "done", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const WORKFLOW_STATUSES = ["pending", "running", "done", "failed"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const MAX_ATTEMPTS = 3;
export const MAX_TASKS_PER_WORKFLOW = 100;
export const DEAD_LETTER_PAGE_SIZE = 50;
export const DEAD_LETTER_PAGE_MAX = 100;
export const LEASE_SECONDS = 30;
export const DEFAULT_TIMEOUT_MS = 30_000;
