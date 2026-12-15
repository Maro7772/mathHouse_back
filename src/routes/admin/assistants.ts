import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission } from "../../middlewares/requirePermission";
import {
    addRisk, assistantOptions, createAssistant, deleteAssistant, getAssistantBoard, getMyBoard, listAssistants, removeRisk, updateAssistant, updateRisk,
} from "../../controllers/admin/assistants";

// Users → Assistants (admins): every assistant, one assistant's students / progress / risk zone, new assistants.
export const assistantsRouter = Router();
// the student form's "Assistant" list (anyone who can add/edit students needs it)
assistantsRouter.get("/options", requirePermission("students", "View"), catchAsync(assistantOptions));
assistantsRouter.get("/", requirePermission("assistants", "View"), catchAsync(listAssistants));
assistantsRouter.post("/", requirePermission("assistants", "Add"), catchAsync(createAssistant));
assistantsRouter.post("/risks", requirePermission("assistants", "Edit"), catchAsync(addRisk));
assistantsRouter.put("/risks/:riskId", requirePermission("assistants", "Edit"), catchAsync(updateRisk));
assistantsRouter.delete("/risks/:riskId", requirePermission("assistants", "Edit"), catchAsync(removeRisk));
assistantsRouter.get("/:id/board", requirePermission("assistants", "View"), catchAsync(getAssistantBoard));
assistantsRouter.put("/:id", requirePermission("assistants", "Edit"), catchAsync(updateAssistant));
assistantsRouter.delete("/:id", requirePermission("assistants", "Delete"), catchAsync(deleteAssistant));

// My students (the assistant): their own students' progress and the risk zone.
export const myStudentsRouter = Router();
myStudentsRouter.get("/board", requirePermission("my_students", "View"), catchAsync(getMyBoard));
myStudentsRouter.post("/risks", requirePermission("my_students", "Edit"), catchAsync(addRisk));
myStudentsRouter.put("/risks/:riskId", requirePermission("my_students", "Edit"), catchAsync(updateRisk));
myStudentsRouter.delete("/risks/:riskId", requirePermission("my_students", "Edit"), catchAsync(removeRisk));
