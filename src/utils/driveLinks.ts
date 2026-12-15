// Drive files that courses use, and links whose file is gone.
//
// Sync from Drive doesn't copy files: a lesson / idea / question keeps the Drive file's own link (a PDF or image in
// uploads/drive, or a video's id in the video library). So:
//   - deleting from the Drive must not remove a file or video something still uses (assetsInUse)
//   - a link whose file was removed (before that protection) is "broken": Sync puts the re-uploaded file in its place
//     (fileMissing / videoMissing), matched through the old Drive layout (driveHistory)
import fs from "fs";
import path from "path";
import { pool } from "../models/connection";

/** the backend folder (src/utils → .. → ..; also from dist/src/utils) */
const ROOT = [path.resolve(__dirname, "../.."), path.resolve(__dirname, "../../..")]
    .find((p) => fs.existsSync(path.join(p, "package.json"))) ?? path.resolve(__dirname, "../..");

/** "https://…/uploads/drive/123-4.pdf?x" → "123-4.pdf" */
export const driveFileName = (url: string | null | undefined) => {
    const m = String(url ?? "").match(/\/uploads\/drive\/([^?#]+)/);
    return m ? decodeURIComponent(m[1]) : null;
};

/** a link to a file on this server whose file isn't there any more (other links: not ours to judge) */
export const fileMissing = (url: string | null | undefined) => {
    const u = String(url ?? "");
    if (!u.includes("/uploads/")) return false;
    const rel = "uploads/" + u.split("/uploads/")[1].split(/[?#]/)[0];
    try {
        return !fs.existsSync(path.join(ROOT, decodeURIComponent(rel)));
    } catch {
        return false;
    }
};

// ── the video library ─────────────────────────────────────────────────────
// Bunny's status of a video: 0 created (nothing sent yet), 1 uploaded, 2 processing, 3 transcoding, 4 finished,
// 5 error, 6 upload failed
let lib: { at: number; guids: Set<string>; status: Map<string, number> } | null = null;
async function loadLibrary() {
    if (lib && Date.now() - lib.at < 5 * 60 * 1000) return lib;
    const id = process.env.BUNNY_LIBRARY_ID, key = process.env.BUNNY_API_KEY;
    if (!id || !key) return null;
    try {
        const guids = new Set<string>();
        const status = new Map<string, number>();
        for (let page = 1; page <= 100; page++) {
            const r = await fetch(`https://video.bunnycdn.com/library/${id}/videos?page=${page}&itemsPerPage=1000`, {
                headers: { AccessKey: key, Accept: "application/json" },
            });
            if (!r.ok) return null;
            const j: any = await r.json();
            (j.items ?? []).forEach((v: any) => { guids.add(v.guid); status.set(v.guid, Number(v.status)); });
            if (!j.items?.length || guids.size >= Number(j.totalItems ?? 0)) break;
        }
        lib = { at: Date.now(), guids, status };
        return lib;
    } catch {
        return null;
    }
}
/** every video id in the library (kept 5 minutes); null if the library can't be asked (then nothing counts as gone) */
export async function libraryGuids(): Promise<Set<string> | null> {
    return (await loadLibrary())?.guids ?? null;
}
/** the library's status of each video (see above); null if the library can't be asked */
export async function libraryStatus(): Promise<Map<string, number> | null> {
    return (await loadLibrary())?.status ?? null;
}
export const videoMissing = (guid: string | null | undefined, guids: Set<string> | null) => !!guid && !!guids && !guids.has(guid);

// ── where Drive links are kept ──────────────────────────────────────────────
let cols: { t: string; c: string }[] | null = null;
/** text columns (outside the Drive's own tables) that may hold a file link or a video id */
async function linkColumns() {
    if (cols) return cols;
    const [rows]: any = await pool.query(
        `SELECT table_name t, column_name c FROM information_schema.columns
         WHERE table_schema = DATABASE() AND data_type IN ('char','varchar','text','mediumtext','longtext')
           AND table_name NOT LIKE 'drive\\_%' AND column_name REGEXP 'pdf|image|video|guid|url|file|document|material'`,
    );
    cols = rows.map((r: any) => ({ t: r.t ?? r.TABLE_NAME, c: r.c ?? r.COLUMN_NAME }));
    return cols!;
}

/** the Drive files (by asset id) that a lesson, idea, question, homework… still uses */
export async function assetsInUse(assets: { id: string; type: string; bunnyGuid: string | null; sourceUrl: string | null }[]) {
    const used = new Set<string>();
    if (!assets.length) return used;
    const columns = await linkColumns();
    const names = new Map<string, string>(); // file name → asset id
    const guids = new Map<string, string>();
    assets.forEach((a) => {
        if (a.type === "video" && a.bunnyGuid) guids.set(a.bunnyGuid, a.id);
        const n = driveFileName(a.sourceUrl);
        if (n) names.set(n, a.id);
    });
    for (const { t, c } of columns) {
        if (names.size) {
            const [rows]: any = await pool.query(`SELECT DISTINCT \`${c}\` v FROM \`${t}\` WHERE \`${c}\` LIKE '%/uploads/drive/%'`);
            rows.forEach((r: any) => { const id = names.get(driveFileName(r.v) ?? ""); if (id) used.add(id); });
        }
        const list = [...guids.keys()];
        for (let i = 0; i < list.length; i += 500) {
            const [rows]: any = await pool.query(`SELECT DISTINCT \`${c}\` v FROM \`${t}\` WHERE \`${c}\` IN (?)`, [list.slice(i, i + 500)]);
            rows.forEach((r: any) => { const id = guids.get(r.v); if (id) used.add(id); });
        }
    }
    return used;
}

// ── the old Drive layout ────────────────────────────────────────────────────
/** one step of a Drive path, written the same way whatever the capitals / dashes ("Ch 10 - DONE" = "ch 10") */
export const keyPart = (s: string) => String(s ?? "").toLowerCase().replace(/[_\-.:*()&,/\\]+/g, " ")
    .replace(/\s+-?\s*done\s*$/, "").replace(/\s+/g, " ").trim();
/** where a file sits under its course folder: "ch 1/ch 1 l 1 ratio & proportion/q1/question" */
export const driveKey = (foldersBelowCourse: string[], title: string) => [...foldersBelowCourse, title].map(keyPart).join("/");

/** which lesson PDFs / PowerPoints are pictures of a Zoom class (the teacher's writing, Zoom's tools on the slides) and
 *  which are clean — checked once from the slide pictures on the PC the Drive was uploaded from (tools/deck-check),
 *  saved in data/deck-kinds.json as { "course/folder/…/file pdf": 1 (Zoom) | 0 (clean) } */
let deckKindMap: Record<string, number> | null = null;
export const deckKey = (foldersFromDriveTop: string[], fileName: string) => [...foldersFromDriveTop, fileName].map(keyPart).join("/");
export function deckKinds(): Record<string, number> {
    if (deckKindMap) return deckKindMap;
    try {
        deckKindMap = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "deck-kinds.json"), "utf8"));
    } catch {
        deckKindMap = {};
    }
    return deckKindMap!;
}

type History = { files: Record<string, string>; videos: Record<string, string> };
let history: History | null = null;
/** what each old Drive file was (by its file name / video id) — saved from the Drive as it was on 2026-11-03, so links
 *  to files deleted since can be matched to the same file uploaded again */
export function driveHistory(): History {
    if (history) return history;
    try {
        history = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "drive-history.json"), "utf8"));
    } catch {
        history = { files: {}, videos: {} };
    }
    return history!;
}
/** the old Drive path of a link (a file link or a video id), if known */
export const oldKeyOf = (link: string | null | undefined, kind: "file" | "video") => {
    if (!link) return null;
    const h = driveHistory();
    return kind === "video" ? h.videos[link] ?? null : h.files[driveFileName(link) ?? ""] ?? null;
};
