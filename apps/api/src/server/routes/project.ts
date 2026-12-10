import type { Hono } from "hono";
import {
  getProjectState,
  ProjectSnapshotConflictError,
  ProjectSnapshotOverwriteRejectedError,
  ProjectStoreUnavailableError,
  saveProjectSnapshot,
  saveProjectSnapshotTimestamp
} from "../../domain/project/project-store.js";
import { errorResponse } from "../http/errors.js";
import { readJson } from "../http/json.js";
import { logProjectSaveRejected, parseProjectPayload } from "../http/validation.js";

export function registerProjectRoutes(app: Hono): void {
  app.get("/api/project", (c) => {
    try {
      return c.json(getProjectState());
    } catch (error) {
      if (error instanceof ProjectStoreUnavailableError) {
        return c.json(
          errorResponse(
            error.code,
            "Saved project data could not be read safely. Stop editing and restore from a backup before continuing."
          ),
          503
        );
      }

      throw error;
    }
  });

  app.put("/api/project", async (c) => {
    const payload = await readJson(c.req.raw);
    if (!payload.ok) {
      logProjectSaveRejected(payload.error, c.req.raw);
      return c.json(payload.error, payload.status ?? 400);
    }

    const parsed = parseProjectPayload(payload.value);
    if (!parsed.ok) {
      logProjectSaveRejected(parsed.error, c.req.raw);
      return c.json(parsed.error, 400);
    }

    try {
      if (c.req.header("x-project-save-light") === "1") {
        const updatedAt = saveProjectSnapshotTimestamp(parsed.value);
        return c.json({ updatedAt }, 200, {
          "X-Project-Updated-At": updatedAt
        });
      }

      const state = saveProjectSnapshot(parsed.value);
      return c.json(state, 200, {
        "X-Project-Updated-At": state.updatedAt
      });
    } catch (error) {
      if (error instanceof ProjectSnapshotConflictError) {
        return c.json(
          errorResponse(
            error.code,
            "The project was updated by another tab. Reload the project before saving again."
          ),
          409
        );
      }

      if (error instanceof ProjectSnapshotOverwriteRejectedError) {
        return c.json(
          errorResponse(
            error.code,
            "Refusing to overwrite a non-empty saved canvas with an empty snapshot. Reload the project before saving."
          ),
          409
        );
      }

      if (error instanceof ProjectStoreUnavailableError) {
        return c.json(
          errorResponse(
            error.code,
            "Saved project data could not be read safely. Stop editing and restore from a backup before continuing."
          ),
          503
        );
      }

      throw error;
    }
  });
}
