// Builds data/deck-kinds.json (which lesson PDFs / PowerPoints are pictures of a Zoom class = the answers, and which are
// clean = the session) from the results of tools/deck-check, so Sync from Drive can tell them apart.
//   npx tsx scripts/deck-kinds-build.ts "<deck-check out folder>" [more folders…]
// Each out folder has decks.json (written by tools/deck-check/summary.js); files of the courses in it are replaced,
// the other courses already in data/deck-kinds.json are kept.
import fs from "fs";
import path from "path";
import { deckKey } from "../src/utils/driveLinks";

const target = path.join(__dirname, "..", "data", "deck-kinds.json");
const out: Record<string, number> = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : {};
for (const dir of process.argv.slice(2)) {
    const { course, decks } = JSON.parse(fs.readFileSync(path.join(dir, "decks.json"), "utf8")) as
        { course: string; decks: { file: string; kind: string }[] };
    const prefix = deckKey(course.split("/"), "").replace(/\/$/, "") + "/";
    for (const k of Object.keys(out)) if (k.startsWith(prefix)) delete out[k];
    let zoom = 0;
    for (const d of decks) {
        const parts = d.file.split("/");
        const key = deckKey([...course.split("/"), ...parts.slice(0, -1)], parts[parts.length - 1]);
        out[key] = d.kind === "zoom" ? 1 : 0;
        if (d.kind === "zoom") zoom++;
    }
    console.log(`${course}: ${decks.length} files, ${zoom} Zoom class (answers), ${decks.length - zoom} clean`);
}
fs.writeFileSync(target, JSON.stringify(out));
console.log(`${target}: ${Object.keys(out).length} files`);
