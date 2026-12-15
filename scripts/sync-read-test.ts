// Try the Sync rules on a course folder on disk (no database, nothing sent):
//   npx tsx scripts/sync-read-test.ts "E:\Website Final\ACT - Mahmoud" [--lessons] [--skips]
// Prints the chapters / lessons / ideas / questions / exams Sync would read from that folder once it's in the Drive.
import fs from "fs";
import path from "path";
import { readCourse, DFolder, DFile } from "../src/utils/driveSyncRead";
import { deckKey, deckKinds } from "../src/utils/driveLinks";

const dir = process.argv[2];
const showLessons = process.argv.includes("--lessons");
const showSkips = process.argv.includes("--skips");
if (!dir) { console.log("Give a folder"); process.exit(1); }

let n = 0;
const typeOf = (f: string) => {
    const e = path.extname(f).slice(1).toLowerCase();
    if (["mp4", "mov", "mkv", "avi", "wmv", "flv", "webm", "m4v", "mpeg"].includes(e)) return "video";
    if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(e)) return "image";
    if (e === "pdf") return "pdf";
    if (e === "pptx") return "document";
    return "other";
};
// folders from the top of the Drive (= from "E:\Website Final"), for the session / answers list in data/deck-kinds.json
const DRIVE_TOP = path.resolve(process.env.DRIVE_TOP || "E:/Website Final");
const driveParts = (p: string) => path.relative(DRIVE_TOP, p).split(path.sep).filter(Boolean);
const kinds = deckKinds();
function load(p: string, parentId: string | null): DFolder {
    const id = `d${n++}`;
    const ents = fs.readdirSync(p, { withFileTypes: true });
    const files: DFile[] = ents.filter(e => e.isFile() && typeOf(e.name) !== "other").map(e => ({
        id: `f${n++}`, title: path.basename(e.name, path.extname(e.name)), type: typeOf(e.name), status: "ready",
        bunnyGuid: typeOf(e.name) === "video" ? `g${n}` : null, sourceUrl: `/uploads/drive/${n}${path.extname(e.name)}`,
    }));
    const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    files.forEach((f, i) => {
        const name = ents.filter(e => e.isFile() && typeOf(e.name) !== "other")[i]?.name;
        const k = name ? kinds[deckKey(driveParts(p), name)] : undefined;
        if (k !== undefined) f.zoom = k === 1;
    });
    files.sort((a, b) => collator.compare(a.title, b.title));
    const kids = ents.filter(e => e.isDirectory()).map(e => load(path.join(p, e.name), id)).sort((a, b) => collator.compare(a.name, b.name));
    return { id, name: path.basename(p).trim(), parentId, kids, files };
}

const top = load(dir, null);
const r = readCourse(top, () => true);
const t = { chapters: 0, lessons: 0, pdf: 0, answers: 0, ideas: 0, ideaPdf: 0, ideaVideo: 0, q: 0, qPar: 0, qNoImg: 0, ans: 0, ansVideo: 0, qDated: 0, skips: 0 };
const why = new Map<string, number>();
const skip = (s: { why: string }) => { t.skips++; const k = s.why.replace(/\d+/g, "#").replace(/"[^"]*"/g, '"…"'); why.set(k, (why.get(k) ?? 0) + 1); };
for (const s of r.sections) {
    console.log(`\n=== ${s.kind.toUpperCase()}`);
    for (const c of s.chapters) {
        t.chapters++;
        console.log(`  [${c.name ?? "(by number)"}]${c.nested ? " (nested)" : ""} — ${c.lessons.length} lessons`);
        for (const l of c.lessons) {
            t.lessons++;
            const x = l.content;
            if (x.lessonPdf) t.pdf++;
            if (x.answersPdf) t.answers++;
            t.ideas += x.ideas.length; t.ideaPdf += x.ideas.filter(i => i.pdf).length; t.ideaVideo += x.ideas.filter(i => i.video).length;
            t.q += x.questions.length; t.qPar += x.questions.filter(q => q.parallel).length; t.qNoImg += x.questions.filter(q => !q.image).length;
            t.ans += x.questions.reduce((a, q) => a + q.answers.length, 0); t.ansVideo += x.questions.reduce((a, q) => a + q.answers.filter(y => y.video).length, 0);
            t.qDated += x.questions.filter(q => q.year).length;
            x.skipped.forEach(skip);
            if (showLessons) {
                console.log(`      ${l.name}  · pdf: ${x.lessonPdf?.title ?? "—"}${x.answersPdf ? ` · answers: ${x.answersPdf.title}` : ""} · ideas ${x.ideas.length} · questions ${x.questions.length}${x.skipped.length ? ` · skipped ${x.skipped.length}` : ""}`);
                if (process.argv.includes("--ideas")) x.ideas.forEach(i => console.log(`          idea: ${i.name} [${i.pdf ? "pdf" : ""}${i.video ? " video" : ""}]`));
                if (process.argv.includes("--q")) x.questions.forEach(q => console.log(`          q: ${q.label} img=${q.image?.title ?? "—"} answers=${q.answers.map(a => `${a.video?.title ?? "no video"}+${a.image?.title ?? "no image"}`).join(" | ")} ${q.year ?? ""} ${q.month ?? ""}${q.parallel ? " PARALLEL" : ""}`));
                if (showSkips) x.skipped.forEach(k => console.log(`          skip: ${k.name} — ${k.why}`));
            }
        }
    }
}
r.skipped.forEach(skip);
console.log(`\n=== EXAMS: ${r.exams.length} papers, ${r.exams.reduce((a, e) => a + e.questions.length, 0)} questions`);
r.exams.slice(0, showLessons ? 999 : 8).forEach(e => console.log(`  ${e.path} — ${e.questions.length} q${e.pdf ? ` · pdf ${e.pdf.title}` : ""}${e.skipped.length ? ` · skipped ${e.skipped.length}` : ""}`));
r.exams.forEach(e => e.skipped.forEach(skip));
console.log(`\n=== SKIPPED (course level)`);
r.skipped.forEach(s => console.log(`  ${s.name} — ${s.why}`));
console.log(`\n=== TOTALS`, t);
console.log(`\n=== SKIP REASONS`);
[...why.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${String(v).padStart(5)}  ${k}`));
