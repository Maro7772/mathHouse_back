// Lesson ideas — upload a PDF or a video from the admin's computer (besides picking one from the Drive).
// Uploads land in the Drive too, in the folder "Uploaded from lessons", so they can be reused in other lessons.
//   POST /api/admin/lessons/ideas/upload/pdf    (multipart "file", PDF up to 100 MB) → { sourceUrl, title, id }
//   POST /api/admin/lessons/ideas/upload/video  { title } → { bunnyGuid, uploadCredentials }; the browser then sends
//        the file straight to the video library (resumable), exactly like the Drive page does. The video is usable as
//        soon as it's linked; students can watch it once the library finished processing it.
import { Request, Response } from "express";
import path from "path";
import fs from "fs/promises";
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../models/connection";
import { driveAssets, driveFolders } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors";
import { createBunnyVideoEntry, generateTusUploadCredentials } from "../../drive/services/services";
import { documentExt } from "../../utils/documents";

export const UPLOAD_FOLDER = "Uploaded from lessons";

/** The Drive folder uploads from lessons go to (made the first time). */
async function uploadsFolderId(): Promise<string> {
    const [found] = await db.select({ id: driveFolders.id }).from(driveFolders)
        .where(and(eq(driveFolders.name, UPLOAD_FOLDER), isNull(driveFolders.parentFolderId)));
    if (found) return found.id;
    const id = randomUUID();
    await db.insert(driveFolders).values({ id, name: UPLOAD_FOLDER, parentFolderId: null });
    return id;
}

const cleanTitle = (t: unknown, fallback: string) => {
    const s = typeof t === "string" ? t.trim() : "";
    return (s || fallback).replace(/\s+/g, " ").slice(0, 255);
};

/** POST /api/admin/lessons/ideas/upload/pdf — multipart "file" (+ optional "title") */
export const uploadIdeaPdf = async (req: Request, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) throw new BadRequest("Choose a PDF or PowerPoint file");
    // a PDF or a PowerPoint, kept as it is; anything else is refused
    const ext = documentExt(file.buffer, file.mimetype, file.originalname || "");

    const fileName = `${Date.now()}-${Math.round(Math.random() * 1e9)}.${ext}`;
    const dir = path.join(path.resolve(__dirname, "../../../"), "uploads", "drive");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, fileName), file.buffer);
    const protocol = req.get("x-forwarded-proto") || req.protocol || "https";
    const sourceUrl = `${protocol}://${req.get("host")}/uploads/drive/${fileName}`;

    const title = cleanTitle(req.body?.title, (file.originalname || "PDF").replace(/\.(pdf|pptx)$/i, ""));
    const id = randomUUID();
    // a PowerPoint is a "document" in the Drive (its pickers show it with the PDFs)
    await db.insert(driveAssets).values({ id, title, type: ext === "pdf" ? "pdf" : "document", status: "ready", folderId: await uploadsFolderId(), sourceUrl });
    return SuccessResponse(res, { message: "PDF uploaded", id, title, sourceUrl }, 201);
};

/** POST /api/admin/lessons/ideas/upload/video { title } — get a place in the video library to upload to */
export const startIdeaVideoUpload = async (req: Request, res: Response) => {
    const title = cleanTitle(req.body?.title, "Lesson video");
    const bunnyGuid = await createBunnyVideoEntry(title);
    const uploadCredentials = generateTusUploadCredentials(bunnyGuid);
    await db.insert(driveAssets).values({
        id: randomUUID(), title, type: "video", status: "uploading", folderId: await uploadsFolderId(), bunnyGuid,
    });
    return SuccessResponse(res, { message: "Ready to upload", bunnyGuid, title, uploadCredentials });
};
