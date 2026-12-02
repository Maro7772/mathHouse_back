// Drive → download a whole folder (with its sub-folders) as one .zip.
// PDFs and images are stored on this server (uploads/drive), so they go in the zip as they are.
// Videos live in the Bunny video library (stream only), so they're not in the zip — they're listed in
// "Videos (not included).txt" instead.
// The zip is written by hand (stored, no compression — PDFs and images are already compressed), so it needs no
// extra package and the browser gets the exact size up front (Content-Length → progress bar).
import { Request, Response } from "express";
import { asc, eq } from "drizzle-orm";
import path from "path";
import fs from "fs/promises";
import { db } from "../../models/connection";
import { driveAssets, driveFolders } from "../../models/schema";

const UPLOADS_ROOT = path.resolve(__dirname, "../../../");
const MAX_BYTES = 4_000_000_000; // a plain zip holds up to 4 GB

// ── CRC-32 (zip checksum) ───────────────────────────────────────────────
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};

/** Windows / Mac safe name for a file or folder inside the zip. */
const safeName = (s: string, fallback: string) => {
    const v = String(s ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
    return (v || fallback).slice(0, 120);
};

/** The file on disk behind a drive file's sourceUrl (only inside uploads/). */
const localPath = (sourceUrl: string | null) => {
    if (!sourceUrl || !sourceUrl.includes("/uploads/")) return null;
    const rel = decodeURIComponent(sourceUrl.split("/uploads/")[1].split(/[?#]/)[0]);
    const full = path.resolve(UPLOADS_ROOT, "uploads", rel);
    return full.startsWith(path.resolve(UPLOADS_ROOT, "uploads") + path.sep) ? full : null;
};

type Entry = { name: string; disk?: string; text?: Buffer; size: number };

/** Everything inside the folder, sub-folders included, as paths inside the zip. */
async function collect(folderId: string, prefix: string, entries: Entry[], videos: string[], missing: string[], seen: Set<string>) {
    if (seen.has(folderId)) return; // a folder loop would never end
    seen.add(folderId);
    const used = new Set<string>();
    const unique = (base: string, ext: string) => {
        let n = 1, name = `${base}${ext}`;
        while (used.has(name.toLowerCase())) name = `${base} (${++n})${ext}`;
        used.add(name.toLowerCase());
        return name;
    };

    const files = await db.select({ title: driveAssets.title, type: driveAssets.type, sourceUrl: driveAssets.sourceUrl })
        .from(driveAssets).where(eq(driveAssets.folderId, folderId)).orderBy(asc(driveAssets.title), asc(driveAssets.createdAt));
    for (const f of files) {
        const shown = `${prefix}${f.title}`;
        if (f.type === "video") { videos.push(shown); continue; }
        const disk = localPath(f.sourceUrl);
        const stat = disk ? await fs.stat(disk).catch(() => null) : null;
        if (!disk || !stat?.isFile()) { missing.push(shown); continue; }
        const ext = path.extname(disk).toLowerCase();
        const base = safeName(f.title.toLowerCase().endsWith(ext) ? f.title.slice(0, -ext.length) : f.title, "file");
        entries.push({ name: prefix + unique(base, ext), disk, size: stat.size });
    }

    const subs = await db.select({ id: driveFolders.id, name: driveFolders.name })
        .from(driveFolders).where(eq(driveFolders.parentFolderId, folderId)).orderBy(asc(driveFolders.name));
    for (const s of subs) await collect(s.id, `${prefix}${unique(safeName(s.name, "folder"), "")}/`, entries, videos, missing, seen);
}

const note = (title: string, lines: string[]) => Buffer.from(`${title}\r\n\r\n${lines.map(l => `- ${l}`).join("\r\n")}\r\n`, "utf8");

/** GET /api/drive/folders/:folderId/download → the folder as <name>.zip */
export const downloadFolder = async (req: Request, res: Response) => {
    try {
        const folderId = String(req.params.folderId ?? "").trim();
        const [folder] = await db.select({ id: driveFolders.id, name: driveFolders.name }).from(driveFolders).where(eq(driveFolders.id, folderId));
        if (!folder) return res.status(404).json({ success: false, message: "Folder not found" });

        const entries: Entry[] = [], videos: string[] = [], missing: string[] = [];
        await collect(folder.id, "", entries, videos, missing, new Set());
        if (!entries.length) {
            return res.status(400).json({
                success: false,
                message: videos.length
                    ? "This folder only has videos — videos stay in the video library and can't be downloaded as files"
                    : missing.length ? "The files of this folder aren't on the server" : "This folder is empty",
            });
        }
        if (videos.length) {
            const text = note("These videos are in the video library (stream only), so they are not in this zip:", videos);
            entries.push({ name: "Videos (not included).txt", text, size: text.length });
        }
        if (missing.length) {
            const text = note("These files are listed in the Drive but their file wasn't found on the server:", missing);
            entries.push({ name: "Missing files.txt", text, size: text.length });
        }

        const names = entries.map(e => Buffer.from(e.name, "utf8"));
        const total = entries.reduce((n, e, i) => n + 30 + names[i].length + e.size + 46 + names[i].length, 0) + 22;
        if (total > MAX_BYTES || entries.length > 65535) {
            return res.status(400).json({ success: false, message: "This folder is too big for one zip (over 4 GB) — download its sub-folders one by one" });
        }

        const zipName = `${safeName(folder.name, "folder")}.zip`;
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Length", String(total));
        res.setHeader("Content-Disposition", `attachment; filename="${zipName.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(zipName)}`);
        res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Content-Length");

        // the browser can cancel: stop reading files then
        let aborted = false;
        res.on("close", () => { if (!res.writableFinished) aborted = true; });
        const write = (buf: Buffer) => new Promise<void>((resolve, reject) => {
            if (aborted || res.destroyed) return reject(new Error("aborted"));
            if (res.write(buf)) return resolve();
            const done = (err?: Error) => {
                res.off("drain", onDrain);
                res.off("close", onClose);
                err ? reject(err) : resolve();
            };
            const onDrain = () => done();
            const onClose = () => done(new Error("aborted"));
            res.on("drain", onDrain);
            res.on("close", onClose);
        });

        // DOS date/time of now, for every entry
        const d = new Date();
        const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
        const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
        const central: Buffer[] = [];
        let offset = 0;

        for (let i = 0; i < entries.length; i++) {
            const e = entries[i], name = names[i];
            let data: Buffer;
            try {
                data = e.text ?? await fs.readFile(e.disk!);
            } catch {
                data = Buffer.alloc(0);
            }
            // the size was promised in Content-Length: keep it exact even if the file changed meanwhile
            if (data.length !== e.size) data = data.length > e.size ? data.subarray(0, e.size) : Buffer.concat([data, Buffer.alloc(e.size - data.length)]);
            const crc = crc32(data);

            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50, 0);
            local.writeUInt16LE(20, 4);           // version needed
            local.writeUInt16LE(0x0800, 6);       // UTF-8 names
            local.writeUInt16LE(0, 8);            // stored
            local.writeUInt16LE(dosTime, 10);
            local.writeUInt16LE(dosDate, 12);
            local.writeUInt32LE(crc, 14);
            local.writeUInt32LE(e.size, 18);
            local.writeUInt32LE(e.size, 22);
            local.writeUInt16LE(name.length, 26);
            local.writeUInt16LE(0, 28);
            await write(Buffer.concat([local, name]));
            await write(data);

            const c = Buffer.alloc(46);
            c.writeUInt32LE(0x02014b50, 0);
            c.writeUInt16LE(20, 4);               // made by
            c.writeUInt16LE(20, 6);               // version needed
            c.writeUInt16LE(0x0800, 8);
            c.writeUInt16LE(0, 10);
            c.writeUInt16LE(dosTime, 12);
            c.writeUInt16LE(dosDate, 14);
            c.writeUInt32LE(crc, 16);
            c.writeUInt32LE(e.size, 20);
            c.writeUInt32LE(e.size, 24);
            c.writeUInt16LE(name.length, 28);
            c.writeUInt32LE(offset, 42);          // where the local header starts
            central.push(Buffer.concat([c, name]));
            offset += 30 + name.length + e.size;
        }

        const dir = Buffer.concat(central);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(entries.length, 8);
        end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(dir.length, 12);
        end.writeUInt32LE(offset, 16);
        await write(dir);
        await write(end);
        res.end();
    } catch (error: any) {
        if (error?.message === "aborted") return; // the browser cancelled
        console.error("[Drive Controller] Error downloading folder:", error);
        if (!res.headersSent) return res.status(500).json({ success: false, message: "Internal Server Error" });
        res.destroy();
    }
};
