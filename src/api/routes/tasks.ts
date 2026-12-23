import { Router } from "express";
import { getTaskById } from "../../db/queries/workflows.js";

export const tasksRouter = Router();

tasksRouter.get("/:id", async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }

  try {
    const task = await getTaskById(String(id));
    if (!task) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(task);
  } catch (err) {
    next(err);
  }
});
