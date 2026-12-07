// Admin → Courses → "Sync from Drive": what's uploaded to the Drive (admin.mathshouse.net/drive) shows up in the
// course, in the course's own structure: semesters (Subjects / Camp) → chapters → lessons → lesson PDF, answers PDF,
// ideas (PDF / video) and questions (question image, solution image, solution video).
//
// Drive layout read (missing levels are filled in):
//   <Course folder>                 → the course (ACT II ↔ ACT 2, EST I ↔ EST 1 …) or a new one
//     Subjects/ · Camp/             → the course's Subjects / Camp semester (folders outside them → Subjects)
//       <Chapter folder>/           → chapter ("Ch 1", "Chapter 1 : …" are the same chapter)
//         <Lesson folder>/          → lesson ("Ch 1 L 1 …", "Lecture 01 - …", "L01_…", "First Lecture")
//           *.pdf                   → lesson PDF ("solution"/"answer" in the name → answers PDF)
//           *.mp4                   → an idea with that video
//           Ideas/                  → ideas (one per file, a PDF and video with the same name are one idea; or one per folder)
//           H.W …/  (HW + Solutions sub-folders) → questions, paired by number: question image + solution image
//           <any folder with images> → one question: question image, solution image, solution video
//           <any folder with PDF/video only> → one idea
//       <Lesson folder> directly    → lesson in the semester's chapter (or a new one)
//     Exams/                        → not part of lessons, skipped
//
// Preview first, then add: only what isn't in the course yet is added — nothing is moved or deleted.
// Repair: a link whose file was deleted from the Drive (a lesson PDF, an idea's PDF / video, a question's images /
// video) is replaced by the same file uploaded again — matched by name, or through the old Drive layout
// (data/drive-history.json) — instead of keeping the dead link or adding the question twice.
// Lessons are matched by name or by their numbers (chapter / lesson); a lesson PDF already set is kept.
// Questions come with no correct answer chosen (the Drive has no answer key) — admin sets it later.
// New chapters and lessons have no teacher and no price yet (prices are set in Store).
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    courses, semesters, chapters, lessons, lessonIdeas, questions, questionOptions, questionAnswers,
    category, driveFolders, driveAssets,
} from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { driveKey, fileMissing, libraryGuids, oldKeyOf, videoMissing } from "../../utils/driveLinks";

// ── Drive tree ───────────────────────────────────────────────────────────
type DFile = { id: string; title: string; type: string; status: string; bunnyGuid: string | null; sourceUrl: string | null };
type DFolder = { id: string; name: string; parentId: string | null; kids: DFolder[]; files: DFile[] };

async function loadTree() {
    const rows = await db.select({ id: driveFolders.id, name: driveFolders.name, parentId: driveFolders.parentFolderId }).from(driveFolders);
    const byId = new Map<string, DFolder>(rows.map(r => [r.id, { ...r, name: String(r.name ?? "").trim(), kids: [], files: [] }]));
    const roots: DFolder[] = [];
    byId.forEach(f => {
        const p = f.parentId ? byId.get(f.parentId) : null;
        if (p) p.kids.push(f); else roots.push(f);
    });
    byId.forEach(f => f.kids.sort((a, b) => natural(a.name, b.name)));
    roots.sort((a, b) => natural(a.name, b.name));
    return { byId, roots };
}

async function loadFiles(folder: DFolder) {
    const ids: string[] = [];
    const walk = (f: DFolder) => { ids.push(f.id); f.kids.forEach(walk); };
    walk(folder);
    const map = new Map<string, DFolder>();
    const index = (f: DFolder) => { map.set(f.id, f); f.kids.forEach(index); };
    index(folder);
    for (let i = 0; i < ids.length; i += 1000) {
        const part = ids.slice(i, i + 1000);
        const files = await db.select({
            id: driveAssets.id, title: driveAssets.title, type: driveAssets.type, status: driveAssets.status,
            bunnyGuid: driveAssets.bunnyGuid, sourceUrl: driveAssets.sourceUrl, folderId: driveAssets.folderId,
        }).from(driveAssets).where(inArray(driveAssets.folderId, part));
        files.forEach(f => map.get(f.folderId!)?.files.push({ ...f, title: String(f.title ?? "").trim() }));
    }
    map.forEach(f => f.files.sort((a, b) => natural(a.title, b.title)));
}

// ── names ─────────────────────────────────────────────────────────────────
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const natural = (a: string, b: string) => collator.compare(a ?? "", b ?? "");
const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[_\-.:*()&,/\\]+/g, " ").replace(/\s+-?\s*done\s*$/, "").replace(/\s+/g, " ").trim();
const ROMAN: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4", v: "5" };
/** "ACT II" → "act2", "Pre-EST" → "preest" */
const courseKey = (s: string) => norm(s).split(" ").map(w => ROMAN[w] ?? w).join("");
const ORD: Record<string, number> = {
    first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
    eleventh: 11, twelfth: 12, "1st": 1, "2nd": 2, "3rd": 3,
};
/** Chapter / lesson numbers in a name: "Ch 1 L 3 …" → {ch:1,l:3}; "Lecture 01 - …", "L01_…", "First Lecture" → {l:1} */
function numKey(name: string): { ch?: number; l?: number } {
    const n = norm(name);
    const out: { ch?: number; l?: number } = {};
    const ch = n.match(/\b(?:ch|chapter)\s*0*(\d+)/);
    if (ch) out.ch = Number(ch[1]);
    const l = n.match(/\b(?:l|lesson|lecture|lec)\s*0*(\d+)\b/) || n.match(/\bl0*(\d+)\b/);
    if (l) out.l = Number(l[1]);
    else {
        const o = n.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|1st|2nd|3rd)s?\s+(?:lecture|lesson|day)\b/);
        if (o) out.l = ORD[o[1]];
    }
    return out;
}
const STOP = new Set(["the", "and", "of", "ch", "chapter", "lesson", "lecture", "lec", "dsat", "sat", "est", "act", "camp", "part", "pt", "a", "an", "to", "in"]);
const words = (s: string) => new Set(norm(s).split(" ").filter(w => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w) && !/^l\d+$/.test(w)));
const similar = (a: string, b: string) => {
    const A = words(a), B = words(b);
    if (!A.size || !B.size) return 0;
    let both = 0;
    A.forEach(w => { if (B.has(w)) both++; });
    return both / Math.max(A.size, B.size);
};
const urlPath = (u: string | null | undefined) => (u && u.includes("/uploads/") ? "uploads/" + u.split("/uploads/")[1].split(/[?#]/)[0] : u ?? "");

const isIdeas = (f: DFolder) => /^ideas?$/.test(norm(f.name));
const isHw = (f: DFolder) => /^(h\s?w|homework)\b/.test(norm(f.name));
const isExams = (f: DFolder) => /^(exams?|tests?)$/.test(norm(f.name));
const isCamp = (f: DFolder) => /\bcamp\b/.test(norm(f.name));
const isSubjects = (f: DFolder) => /\bsubjects?\b/.test(norm(f.name));
const images = (f: DFolder) => f.files.filter(x => x.type === "image");
/** PDFs and PowerPoints (a PowerPoint is a "document" in the Drive, used like a PDF) */
const isSlidesFile = (x: DFile) => x.type === "document" && /\.pptx(\?|#|$)/i.test(x.sourceUrl || "");
const pdfs = (f: DFolder) => f.files.filter(x => x.type === "pdf" || isSlidesFile(x));
const videos = (f: DFolder) => f.files.filter(x => x.type === "video");
const isAnswerName = (t: string) => /\b(solutions?|answers?|sol|ans)\b/.test(norm(t)) || / a$/.test(norm(t));
/** a folder that is a lesson: it holds files, an Ideas / H.W folder, or question folders (images) */
const isLessonFolder = (f: DFolder) => f.files.length > 0 || f.kids.some(k => isIdeas(k) || isHw(k) || images(k).length > 0);
const hasAnyFile = (f: DFolder): boolean => f.files.length > 0 || f.kids.some(hasAnyFile);

// ── what a lesson folder holds ──────────────────────────────────────────
type Q = { label: string; image: DFile | null; answerImage: DFile | null; video: DFile | null };
type Idea = { name: string; pdf: DFile | null; video: DFile | null };
type Content = { lessonPdf: DFile | null; answersPdf: DFile | null; ideas: Idea[]; questions: Q[]; skipped: { name: string; why: string }[] };

/** a video that can be linked: ready, or sent and being processed by the video library (students can watch it once ready) */
const readyVideo = (v: DFile | undefined | null) => (v && v.bunnyGuid && ["ready", "processing", "uploaded"].includes(v.status) ? v : null);

function readLesson(folder: DFolder): Content {
    const c: Content = { lessonPdf: null, answersPdf: null, ideas: [], questions: [], skipped: [] };
    const skipVideo = (v: DFile) => c.skipped.push({ name: v.title, why: v.status === "failed" ? "video failed to process" : "video upload didn't finish — upload it again" });

    for (const p of pdfs(folder)) {
        if (/\b(h\s?w|homework)\b/.test(norm(p.title)) && !isAnswerName(p.title)) {
            c.skipped.push({ name: p.title, why: "homework PDF — a lesson has no place for it (add its questions in an H.W folder)" });
            continue;
        }
        if (isAnswerName(p.title) && !c.answersPdf) c.answersPdf = p;
        else if (!c.lessonPdf && !isAnswerName(p.title)) c.lessonPdf = p;
        else c.ideas.push({ name: p.title, pdf: p, video: null });
    }
    for (const v of videos(folder)) {
        if (readyVideo(v)) c.ideas.push({ name: v.title, pdf: null, video: v }); else skipVideo(v);
    }
    images(folder).forEach(i => c.skipped.push({ name: i.title, why: "image directly in the lesson folder (put question images in a folder)" }));
    folder.files.filter(x => !["pdf", "video", "image"].includes(x.type) && !isSlidesFile(x)).forEach(x => c.skipped.push({ name: x.title, why: `${x.type} file` }));

    for (const k of folder.kids) {
        if (isIdeas(k)) {
            // files: a PDF and a video with the same name are one idea
            const byName = new Map<string, Idea>();
            for (const f of [...pdfs(k), ...videos(k)]) {
                if (f.type === "video" && !readyVideo(f)) { skipVideo(f); continue; }
                const key = norm(f.title);
                const idea = byName.get(key) ?? { name: f.title, pdf: null, video: null };
                if (f.type !== "video" && !idea.pdf) idea.pdf = f; // a PDF or a PowerPoint
                if (f.type === "video" && !idea.video) idea.video = f;
                byName.set(key, idea);
            }
            c.ideas.push(...byName.values());
            for (const sub of k.kids) {
                const v = videos(sub)[0];
                if (v && !readyVideo(v)) skipVideo(v);
                const idea = { name: sub.name, pdf: pdfs(sub)[0] ?? null, video: readyVideo(v) };
                if (idea.pdf || idea.video) c.ideas.push(idea);
            }
            continue;
        }
        if (isHw(k)) {
            // HW + Solutions sub-folders, paired by order; or images straight in the folder (no solutions)
            const subs = k.kids;
            const sol = subs.find(s => isAnswerName(s.name));
            const qs = subs.find(s => s !== sol && images(s).length) ?? (images(k).length ? k : null);
            const qImgs = qs ? images(qs) : [];
            const aImgs = sol ? images(sol) : [];
            qImgs.forEach((img, i) => c.questions.push({ label: `${k.name} · Q${i + 1}`, image: img, answerImage: aImgs[i] ?? null, video: null }));
            if (aImgs.length > qImgs.length) c.skipped.push({ name: k.name, why: `${aImgs.length - qImgs.length} solution image(s) without a question image` });
            continue;
        }
        const imgs = images(k);
        // "28th Idea - …", "Introduction …", "Hard Examples": an idea (its images are slides); so is a folder with
        // more than 3 images — a question folder has the question image, the solution image and maybe a video
        const ideaNamed = /\b(idea|introduction|intro|examples?)\b/.test(norm(k.name));
        if (imgs.length && (ideaNamed || imgs.length > 3)) {
            const v = videos(k)[0];
            if (v && !readyVideo(v)) skipVideo(v);
            const idea = { name: k.name, pdf: pdfs(k)[0] ?? null, video: readyVideo(v) };
            if (idea.pdf || idea.video) c.ideas.push(idea);
            else c.skipped.push({ name: k.name, why: `${imgs.length} images and no PDF or video — not a question or an idea` });
            continue;
        }
        if (imgs.length) {
            const answer = imgs.find(i => isAnswerName(i.title)) ?? (imgs.length > 1 ? imgs[imgs.length - 1] : null);
            const question = imgs.find(i => i !== answer) ?? null;
            const v = videos(k)[0];
            if (v && !readyVideo(v)) skipVideo(v);
            c.questions.push({ label: k.name, image: question, answerImage: answer, video: readyVideo(v) });
            if (imgs.length > 2) c.skipped.push({ name: k.name, why: `${imgs.length - 2} extra image(s) in a question folder` });
            continue;
        }
        const v = videos(k)[0];
        if (v && !readyVideo(v)) skipVideo(v);
        const idea = { name: k.name, pdf: pdfs(k)[0] ?? null, video: readyVideo(v) };
        if (idea.pdf || idea.video) c.ideas.push(idea);
        else if (hasAnyFile(k)) c.skipped.push({ name: k.name, why: "folder too deep inside a lesson" });
    }
    return c;
}

// ── the plan ─────────────────────────────────────────────────────────────
type ItemStatus = "new" | "exists" | "fill" | "fix";
type PlanItem = { kind: "lessonPdf" | "answersPdf" | "idea" | "question"; name: string; status: ItemStatus; note?: string; data: any };
type PlanLesson = { key: string; name: string; id: string | null; matchedTo?: string; items: PlanItem[]; skipped: { name: string; why: string }[] };
type PlanChapter = { key: string; name: string; id: string | null; lessons: PlanLesson[] };
type PlanSemester = { key: string; name: string; id: string | null; chapters: PlanChapter[] };

async function buildPlan(folderId: string, courseId: string | null) {
    const { byId } = await loadTree();
    const top = byId.get(folderId);
    if (!top || top.parentId) throw new NotFound("Drive course folder not found");
    await loadFiles(top);
    // where each file sits under the course folder, to match it with what a deleted file was
    const keyOfFile = new Map<string, string>();
    const walkKeys = (f: DFolder, parts: string[]) => {
        f.files.forEach(x => keyOfFile.set(x.id, `${x.type === "video" ? "v" : "f"}:${driveKey(parts, x.title)}`));
        f.kids.forEach(k => walkKeys(k, [...parts, k.name]));
    };
    walkKeys(top, []);
    const oldKey = (link: string | null | undefined, kind: "file" | "video") => { const k = oldKeyOf(link, kind); return k ? `${kind === "video" ? "v" : "f"}:${k}` : null; };
    // links whose file / video is gone
    const guids = await libraryGuids();
    const missingCache = new Map<string, boolean>();
    const goneFile = (u: string | null | undefined) => {
        if (!u) return false;
        if (!missingCache.has(u)) missingCache.set(u, fileMissing(u));
        return missingCache.get(u)!;
    };
    const goneVideo = (g: string | null | undefined) => videoMissing(g, guids);

    // what the course has now
    const course = courseId ? (await db.select().from(courses).where(eq(courses.id, courseId)))[0] : null;
    if (courseId && !course) throw new NotFound("Course not found");
    const sems = course ? await db.select({ id: semesters.id, name: semesters.name }).from(semesters).where(eq(semesters.courseId, course.id)) : [];
    const chs = course ? await db.select({ id: chapters.id, name: chapters.name, semesterId: chapters.semesterId, order: chapters.order })
        .from(chapters).where(eq(chapters.courseId, course.id)).orderBy(asc(chapters.order)) : [];
    const ls = course ? await db.select({ id: lessons.id, name: lessons.name, chapterId: lessons.chapterId, pdf: lessons.session_pdf, answersPdf: lessons.session_answers_pdf })
        .from(lessons).where(eq(lessons.courseId, course.id)) : [];
    const lessonIds = ls.map(l => l.id);
    const ideas = lessonIds.length ? await db.select({ id: lessonIdeas.id, lessonId: lessonIdeas.lessonId, idea: lessonIdeas.idea, pdf: lessonIdeas.pdf, guid: lessonIdeas.bunnyGuid })
        .from(lessonIdeas).where(inArray(lessonIdeas.lessonId, lessonIds)) : [];
    const qs = lessonIds.length ? await db.select({ id: questions.id, lessonId: questions.lessonId, image: questions.image, answerId: questionAnswers.id, aImage: questionAnswers.image, aVideo: questionAnswers.video })
        .from(questions).leftJoin(questionAnswers, eq(questionAnswers.questionId, questions.id)).where(inArray(questions.lessonId, lessonIds)) : [];
    const chapterOf = new Map(chs.map(c => [c.id, c]));
    const hasSemesters = sems.length > 0;

    const semesterFor = (kind: "subjects" | "camp"): { key: string; name: string; id: string | null } => {
        if (!hasSemesters) return { key: "none", name: "", id: null }; // a course without semesters keeps none
        const found = sems.find(s => (kind === "camp" ? /\bcamp\b/i : /subject/i).test(s.name))
            ?? (kind === "subjects" ? sems.find(s => !/\bcamp\b/i.test(s.name)) : undefined);
        return found ? { key: found.id, name: found.name, id: found.id } : { key: `new:${kind}`, name: kind === "camp" ? "Camp" : "Subjects", id: null };
    };

    const plan: PlanSemester[] = [];
    const skipped: { name: string; why: string }[] = [];
    const usedLessons = new Set<string>();
    const semNode = (s: { key: string; name: string; id: string | null }) => {
        let n = plan.find(x => x.key === s.key);
        if (!n) { n = { ...s, chapters: [] }; plan.push(n); }
        return n;
    };
    /** does an existing chapter belong to this semester (a course without semesters: all of them; a new semester: none) */
    // (chapters of a course with semesters that have none set are looked at from every semester)
    const inSemester = (sem: PlanSemester, semesterId: string | null | undefined) =>
        sem.id ? semesterId === sem.id || !semesterId : sem.key === "none";
    const chaptersIn = (sem: PlanSemester) => chs.filter(c => inSemester(sem, c.semesterId));
    const chapterNode = (sem: PlanSemester, name: string, existingId: string | null) => {
        const key = existingId ?? `new:${norm(name)}`;
        let n = sem.chapters.find(c => c.key === key);
        if (!n) { n = { key, name: existingId ? chapterOf.get(existingId)!.name : name, id: existingId, lessons: [] }; sem.chapters.push(n); }
        return n;
    };
    const findChapter = (sem: PlanSemester, name: string): string | null => {
        const list = chaptersIn(sem);
        const exact = list.find(c => norm(c.name) === norm(name));
        if (exact) return exact.id;
        const k = numKey(name);
        if (k.ch != null) {
            const byNum = list.filter(c => numKey(c.name).ch === k.ch);
            if (byNum.length === 1) return byNum[0].id;
        }
        const sim = list.map(c => ({ c, s: similar(c.name, name) })).sort((a, b) => b.s - a.s)[0];
        return sim && sim.s >= 0.6 ? sim.c.id : null;
    };
    /** an existing lesson of the course this Drive lesson is */
    const findLesson = (sem: PlanSemester, chapterId: string | null, name: string) => {
        const inSem = ls.filter(l => !usedLessons.has(l.id) && inSemester(sem, chapterOf.get(l.chapterId)?.semesterId));
        const exact = inSem.find(l => norm(l.name) === norm(name));
        if (exact) return { l: exact, by: "name" };
        const k = numKey(name);
        if (k.ch != null && k.l != null) {
            const m = inSem.filter(l => { const x = numKey(l.name); return x.ch === k.ch && x.l === k.l; });
            if (m.length === 1) return { l: m[0], by: `chapter ${k.ch} lesson ${k.l}` };
        }
        if (k.l != null) {
            const pool = chapterId ? inSem.filter(l => l.chapterId === chapterId) : inSem;
            // same lesson number, and the same chapter number (or neither has one)
            const m = pool.filter(l => { const x = numKey(l.name); return x.l === k.l && x.ch === k.ch; });
            if (m.length === 1) return { l: m[0], by: `lesson ${k.l}` };
        }
        if (chapterId) {
            const sim = inSem.filter(l => l.chapterId === chapterId).map(l => ({ l, s: similar(l.name, name) })).sort((a, b) => b.s - a.s)[0];
            if (sim && sim.s >= 0.6) return { l: sim.l, by: "similar name" };
        }
        return null;
    };

    const ideaPdfs = new Set(ideas.filter(i => i.pdf).map(i => urlPath(i.pdf)));
    const ideaGuids = new Set(ideas.filter(i => i.guid).map(i => i.guid!));
    const qPaths = new Set(qs.flatMap(q => [q.image, q.aImage]).filter(Boolean).map(urlPath));
    const qVideos = new Set(qs.filter(q => q.aVideo).map(q => q.aVideo!));

    // what a deleted file was in the old Drive → the idea / question that showed it
    const ideaByOldKey = new Map<string, typeof ideas[number]>();
    ideas.forEach(x => [oldKey(x.pdf, "file"), oldKey(x.guid, "video")].forEach(k => { if (k && !ideaByOldKey.has(k)) ideaByOldKey.set(k, x); }));
    const qByOldKey = new Map<string, typeof qs[number]>();
    qs.forEach(x => [oldKey(x.image, "file"), oldKey(x.aImage, "file"), oldKey(x.aVideo, "video")].forEach(k => { if (k && !qByOldKey.has(k)) qByOldKey.set(k, x); }));
    const keyOf = (f: DFile | null) => (f ? keyOfFile.get(f.id) ?? null : null);
    const matchedQs = new Set<string>(); // existing questions a Drive question was matched to
    let repaired = 0; // links the plan repairs

    const lessonItems = (lessonId: string | null, content: Content): PlanItem[] => {
        const l = lessonId ? ls.find(x => x.id === lessonId) : null;
        const myIdeas = ideas.filter(i => i.lessonId === lessonId);
        const items: PlanItem[] = [];
        if (content.lessonPdf) {
            const same = l?.pdf && urlPath(l.pdf) === urlPath(content.lessonPdf.sourceUrl);
            const broken = !same && goneFile(l?.pdf);
            if (broken) repaired++;
            items.push({ kind: "lessonPdf", name: content.lessonPdf.title, status: !l ? "new" : l.pdf && !broken ? "exists" : "fill",
                note: broken ? "the lesson's PDF was deleted — this one takes its place" : l?.pdf && !same ? "the lesson already has a PDF — kept" : undefined,
                data: { url: content.lessonPdf.sourceUrl } });
        }
        if (content.answersPdf) {
            const same = l?.answersPdf && urlPath(l.answersPdf) === urlPath(content.answersPdf.sourceUrl);
            const broken = !same && goneFile(l?.answersPdf);
            if (broken) repaired++;
            items.push({ kind: "answersPdf", name: content.answersPdf.title, status: !l ? "new" : l.answersPdf && !broken ? "exists" : "fill",
                note: broken ? "the lesson's answers PDF was deleted — this one takes its place" : l?.answersPdf && !same ? "the lesson already has an answers PDF — kept" : undefined,
                data: { url: content.answersPdf.sourceUrl } });
        }
        for (const i of content.ideas) {
            const data = { name: i.name.slice(0, 255), pdf: i.pdf?.sourceUrl ?? null, guid: i.video?.bunnyGuid ?? null };
            const kind = [i.pdf && "PDF", i.video && "video"].filter(Boolean).join(" + ");
            // the same Drive file in any lesson of the course
            if ((i.pdf && ideaPdfs.has(urlPath(i.pdf.sourceUrl))) || (i.video && ideaGuids.has(i.video.bunnyGuid!))) {
                items.push({ kind: "idea", name: i.name, status: "exists", note: kind, data });
                continue;
            }
            // the idea that showed this file before it was deleted, or an idea of this name in this lesson
            const old = (keyOf(i.pdf) && ideaByOldKey.get(keyOf(i.pdf)!)) || (keyOf(i.video) && ideaByOldKey.get(keyOf(i.video)!))
                || myIdeas.find(x => norm(x.idea) === norm(i.name));
            if (!old) {
                items.push({ kind: "idea", name: i.name, status: "new", note: kind, data });
                continue;
            }
            const fix: { pdf?: string; guid?: string } = {};
            if (i.pdf?.sourceUrl && old.pdf && goneFile(old.pdf)) fix.pdf = i.pdf.sourceUrl;
            if (i.video?.bunnyGuid && old.guid && goneVideo(old.guid)) fix.guid = i.video.bunnyGuid;
            const n = Object.keys(fix).length;
            repaired += n;
            items.push({ kind: "idea", name: i.name, status: n ? "fix" : "exists",
                note: n ? `its ${[fix.pdf && "PDF", fix.guid && "video"].filter(Boolean).join(" and ")} was deleted — replaced with this one` : kind,
                data: { ...data, ideaId: old.id, fix } });
        }
        for (const q of content.questions) {
            const data = { image: q.image?.sourceUrl ?? null, answerImage: q.answerImage?.sourceUrl ?? null, video: q.video?.bunnyGuid ?? null };
            const what = [q.image ? "question image" : "no question image", q.answerImage && "solution image", q.video && "solution video"].filter(Boolean).join(" · ");
            const paths = [q.image?.sourceUrl, q.answerImage?.sourceUrl].filter(Boolean).map(urlPath);
            // the same Drive image or video on any question of the course
            if (paths.some(x => qPaths.has(x)) || (q.video && qVideos.has(q.video.bunnyGuid!))) {
                items.push({ kind: "question", name: q.label, status: "exists", note: what, data });
                continue;
            }
            // the question that showed these files before they were deleted
            const old = [keyOf(q.image), keyOf(q.answerImage), keyOf(q.video)].map(k => (k ? qByOldKey.get(k) : undefined)).find(Boolean);
            if (!old) {
                items.push({ kind: "question", name: q.label, status: "new", note: what, data });
                continue;
            }
            matchedQs.add(old.id);
            const fix: { image?: string; answerImage?: string; video?: string } = {};
            if (data.image && old.image && goneFile(old.image)) fix.image = data.image;
            if (data.answerImage && old.aImage && goneFile(old.aImage)) fix.answerImage = data.answerImage;
            if (data.video && old.aVideo && goneVideo(old.aVideo)) fix.video = data.video;
            const n = Object.keys(fix).length;
            repaired += n;
            items.push({ kind: "question", name: q.label, status: n ? "fix" : "exists",
                note: n ? `its ${[fix.image && "question image", fix.answerImage && "solution image", fix.video && "solution video"].filter(Boolean).join(", ")} was deleted — replaced` : what,
                data: { ...data, questionId: old.id, answerId: old.answerId ?? null, fix } });
        }
        // questions of this lesson that show deleted files and that nothing here matched (the new ones may repeat them)
        if (l) {
            const lost = new Set(qs.filter(x => x.lessonId === l.id && !matchedQs.has(x.id)
                && (goneFile(x.image) || goneFile(x.aImage) || goneVideo(x.aVideo))).map(x => x.id)).size;
            if (lost) content.skipped.push({ name: `${lost} existing question${lost === 1 ? "" : "s"}`, why: "show deleted files and couldn't be matched to this folder — check them (new questions here may repeat them)" });
        }
        return items;
    };

    const addLesson = (sem: PlanSemester, chapterHint: { name: string; id: string | null } | null, folder: DFolder) => {
        if (!hasAnyFile(folder)) return;
        const content = readLesson(folder);
        const match = findLesson(sem, chapterHint?.id ?? null, folder.name);
        const items = lessonItems(match?.l.id ?? null, content);
        if (!match && !items.some(i => i.status !== "exists")) {
            skipped.push({ name: folder.name, why: "everything in it is already in the course" });
            return;
        }
        let chNode: PlanChapter;
        if (match) {
            usedLessons.add(match.l.id);
            chNode = chapterNode(sem, "", match.l.chapterId);
        } else if (chapterHint) {
            chNode = chapterNode(sem, chapterHint.name, chapterHint.id);
        } else {
            // a lesson straight in the semester / course: its numbered chapter, the only chapter, or a new one
            const k = numKey(folder.name);
            const list = chaptersIn(sem);
            const byNum = k.ch != null ? list.filter(c => numKey(c.name).ch === k.ch) : [];
            const pick = byNum.length === 1 ? byNum[0] : !byNum.length && k.ch == null && list.length === 1 ? list[0] : null;
            chNode = pick ? chapterNode(sem, "", pick.id)
                : chapterNode(sem, k.ch != null ? `Chapter ${k.ch}` : `Lessons of ${course?.name ?? top.name}`, null);
        }
        chNode.lessons.push({
            key: folder.id, name: match ? match.l.name : folder.name.replace(/\s*-\s*done\s*$/i, "").slice(0, 255), id: match?.l.id ?? null,
            matchedTo: match ? `${match.by}` : undefined, items, skipped: content.skipped,
        });
    };

    const walkSemester = (sem: PlanSemester, container: DFolder, isRoot: boolean) => {
        for (const k of container.kids) {
            if (isRoot && isExams(k)) { skipped.push({ name: k.name, why: "exams aren't part of lessons" }); continue; }
            if (isRoot && (isCamp(k) || isSubjects(k)) && !isLessonFolder(k)) {
                walkSemester(semNode(semesterFor(isCamp(k) ? "camp" : "subjects")), k, false);
                continue;
            }
            if (isIdeas(k) || isHw(k)) { skipped.push({ name: k.name, why: "not inside a lesson folder" }); continue; }
            if (isLessonFolder(k)) { addLesson(sem, null, k); continue; }
            // a chapter: each folder inside is a lesson
            const id = findChapter(sem, k.name);
            const hint = { name: k.name.replace(/\s*-\s*done\s*$/i, "").slice(0, 255), id };
            for (const l of k.kids) addLesson(sem, hint, l);
            k.files.forEach(f => skipped.push({ name: `${k.name} / ${f.title}`, why: "file directly in a chapter folder" }));
        }
        if (isRoot) container.files.forEach(f => skipped.push({ name: f.title, why: "file directly in the course folder" }));
    };
    walkSemester(semNode(semesterFor("subjects")), top, true);

    // order and tidy: drop empty nodes
    plan.forEach(s => s.chapters = s.chapters.filter(c => c.lessons.length));
    const result = plan.filter(s => s.chapters.length);
    const all = result.flatMap(s => s.chapters.flatMap(c => c.lessons.flatMap(l => l.items)));
    const count = (k: PlanItem["kind"], st?: ItemStatus) => all.filter(i => i.kind === k && (!st || i.status === st)).length;
    const lessonsAll = result.flatMap(s => s.chapters.flatMap(c => c.lessons));
    const summary = {
        newSemesters: result.filter(s => !s.id && s.key !== "none").length,
        newChapters: result.flatMap(s => s.chapters).filter(c => !c.id).length,
        newLessons: lessonsAll.filter(l => !l.id).length,
        matchedLessons: lessonsAll.filter(l => l.id).length,
        newIdeas: count("idea", "new"), newQuestions: count("question", "new"),
        pdfs: all.filter(i => (i.kind === "lessonPdf" || i.kind === "answersPdf") && i.status !== "exists").length,
        alreadyThere: all.filter(i => i.status === "exists").length,
        skipped: skipped.length + lessonsAll.reduce((n, l) => n + l.skipped.length, 0),
        // links to deleted files: repaired by this sync, and still broken in the course after it
        repaired,
        brokenLeft: Math.max(0, ls.reduce((n, l) => n + Number(goneFile(l.pdf)) + Number(goneFile(l.answersPdf)), 0)
            + ideas.reduce((n, x) => n + Number(goneFile(x.pdf)) + Number(goneVideo(x.guid)), 0)
            + qs.reduce((n, x) => n + Number(goneFile(x.image)) + Number(goneFile(x.aImage)) + Number(goneVideo(x.aVideo)), 0) - repaired),
    };
    return { folder: { id: top.id, name: top.name }, course: course ? { id: course.id, name: course.name, categoryId: course.categoryId } : null, hasSemesters, plan: result, skipped, summary };
}

// ── endpoints ────────────────────────────────────────────────────────────
/** GET /api/admin/drive-sync → Drive course folders (matched to courses), courses, categories */
export const getDriveSyncOptions = async (_req: Request, res: Response) => {
    const { roots, byId } = await loadTree();
    const [courseRows, categoryRows, counts] = await Promise.all([
        db.select({ id: courses.id, name: courses.name }).from(courses).orderBy(asc(courses.name)),
        db.select({ id: category.id, name: category.name }).from(category).orderBy(asc(category.name)),
        db.select({ folderId: driveAssets.folderId, n: sql<number>`COUNT(*)` }).from(driveAssets).groupBy(driveAssets.folderId),
    ]);
    const perFolder = new Map(counts.map(c => [c.folderId, Number(c.n)]));
    const total = (f: { id: string }): number => (perFolder.get(f.id) ?? 0) + (byId.get(f.id)?.kids ?? []).reduce((n, k) => n + total(k), 0);
    return SuccessResponse(res, {
        folders: roots.map(f => {
            const match = courseRows.find(c => courseKey(c.name) === courseKey(f.name));
            return { id: f.id, name: f.name, files: total(f), folders: f.kids.length, courseId: match?.id ?? null };
        }),
        courses: courseRows, categories: categoryRows,
    });
};

/** POST /api/admin/drive-sync/preview { folderId, courseId? } → what would be added */
export const previewDriveSync = async (req: Request, res: Response) => {
    const folderId = String(req.body?.folderId ?? "");
    const courseId = req.body?.courseId ? String(req.body.courseId) : null;
    if (!folderId) throw new BadRequest("Choose a Drive folder");
    return SuccessResponse(res, await buildPlan(folderId, courseId));
};

/** POST /api/admin/drive-sync/apply { folderId, courseId? | newCourse: { name, categoryId }, skipLessons?: [lesson keys] } */
export const applyDriveSync = async (req: Request, res: Response) => {
    const folderId = String(req.body?.folderId ?? "");
    let courseId = req.body?.courseId ? String(req.body.courseId) : null;
    const newCourse = req.body?.newCourse;
    if (!folderId) throw new BadRequest("Choose a Drive folder");

    let createdCourse = false;
    if (!courseId) {
        const name = String(newCourse?.name ?? "").trim();
        const categoryId = String(newCourse?.categoryId ?? "");
        if (!name) throw new BadRequest("Choose a course, or name the new course");
        if (!categoryId) throw new BadRequest("Choose the new course's category");
        const [cat] = await db.select({ id: category.id }).from(category).where(eq(category.id, categoryId));
        if (!cat) throw new NotFound("Category not found");
        const [dup] = await db.select({ id: courses.id }).from(courses).where(eq(courses.name, name));
        if (dup) throw new BadRequest(`A course named "${name}" already exists — choose it instead`);
        courseId = randomUUID();
        await db.insert(courses).values({ id: courseId, name: name.slice(0, 255), categoryId, isHaveSemester: false });
        createdCourse = true;
    }

    const p = await buildPlan(folderId, courseId);
    const course = p.course!;
    // lessons unticked in the preview (by their Drive folder id)
    const leaveOut = new Set<string>(Array.isArray(req.body?.skipLessons) ? req.body.skipLessons.map(String) : []);
    p.plan.forEach(s => s.chapters.forEach(c => { c.lessons = c.lessons.filter(l => !leaveOut.has(l.key)); }));
    p.plan.forEach(s => { s.chapters = s.chapters.filter(c => c.lessons.length); });
    p.plan = p.plan.filter(s => s.chapters.length);
    const done = { semesters: 0, chapters: 0, lessons: 0, pdfs: 0, ideas: 0, questions: 0, repaired: 0 };

    try {
        await db.transaction(async (tx) => {
            const [{ m: chMax } = { m: 0 }] = await tx.select({ m: max(chapters.order) }).from(chapters).where(eq(chapters.courseId, course.id));
            let chapterOrder = Number(chMax ?? 0);
            for (const s of p.plan) {
                let semesterId = s.id;
                if (!semesterId && s.key !== "none") {
                    semesterId = randomUUID();
                    await tx.insert(semesters).values({ id: semesterId, name: s.name, courseId: course.id });
                    done.semesters++;
                }
                for (const c of s.chapters) {
                    let chapterId = c.id;
                    if (!chapterId) {
                        chapterId = randomUUID();
                        // chapter names are unique across courses
                        const [taken] = await tx.select({ id: chapters.id }).from(chapters).where(eq(chapters.name, c.name));
                        await tx.insert(chapters).values({
                            id: chapterId, name: (taken ? `${c.name} (${course.name})` : c.name).slice(0, 255), courseId: course.id,
                            semesterId: semesterId ?? null, categoryId: course.categoryId, teacherId: null, order: ++chapterOrder,
                        });
                        done.chapters++;
                    }
                    const [{ m: lMax } = { m: 0 }] = await tx.select({ m: max(lessons.order) }).from(lessons).where(eq(lessons.chapterId, chapterId));
                    let lessonOrder = Number(lMax ?? 0);
                    for (const l of c.lessons) {
                        const pdf = l.items.find(i => i.kind === "lessonPdf" && i.status !== "exists")?.data.url ?? null;
                        const answers = l.items.find(i => i.kind === "answersPdf" && i.status !== "exists")?.data.url ?? null;
                        let lessonId = l.id;
                        if (!lessonId) {
                            lessonId = randomUUID();
                            await tx.insert(lessons).values({
                                id: lessonId, name: l.name, chapterId, courseId: course.id, categoryId: course.categoryId, teacherId: null,
                                session_pdf: pdf, session_answers_pdf: answers, order: ++lessonOrder,
                            });
                            done.lessons++;
                            done.pdfs += (pdf ? 1 : 0) + (answers ? 1 : 0);
                        } else if (pdf || answers) {
                            const set: any = {};
                            if (pdf) set.session_pdf = pdf;
                            if (answers) set.session_answers_pdf = answers;
                            await tx.update(lessons).set(set).where(eq(lessons.id, lessonId));
                            done.pdfs += (pdf ? 1 : 0) + (answers ? 1 : 0);
                        }

                        const newIdeas = l.items.filter(i => i.kind === "idea" && i.status === "new");
                        if (newIdeas.length) {
                            const [{ m: iMax } = { m: 0 }] = await tx.select({ m: max(lessonIdeas.ideaOrder) }).from(lessonIdeas).where(eq(lessonIdeas.lessonId, lessonId));
                            let ideaOrder = Number(iMax ?? 0);
                            await tx.insert(lessonIdeas).values(newIdeas.map(i => ({
                                id: randomUUID(), lessonId: lessonId!, idea: i.data.name, ideaOrder: ++ideaOrder, pdf: i.data.pdf, video: null, bunnyGuid: i.data.guid,
                            })));
                            done.ideas += newIdeas.length;
                        }

                        // links to deleted files: the same file uploaded again takes their place
                        for (const i of l.items.filter(x => x.status === "fix")) {
                            const fix = i.data.fix ?? {};
                            if (i.kind === "idea") {
                                const set: any = {};
                                if (fix.pdf) set.pdf = fix.pdf;
                                if (fix.guid) set.bunnyGuid = fix.guid;
                                if (Object.keys(set).length) await tx.update(lessonIdeas).set(set).where(eq(lessonIdeas.id, i.data.ideaId));
                            } else if (i.kind === "question") {
                                if (fix.image) await tx.update(questions).set({ image: fix.image }).where(eq(questions.id, i.data.questionId));
                                const ans: any = {};
                                if (fix.answerImage) ans.image = fix.answerImage;
                                if (fix.video) ans.video = fix.video;
                                if (Object.keys(ans).length) {
                                    if (i.data.answerId) await tx.update(questionAnswers).set(ans).where(eq(questionAnswers.id, i.data.answerId));
                                    else await tx.insert(questionAnswers).values({ id: randomUUID(), questionId: i.data.questionId, ...ans });
                                }
                            }
                            done.repaired += Object.keys(fix).length;
                        }
                        // a lesson PDF put in place of a deleted one
                        done.repaired += l.items.filter(x => (x.kind === "lessonPdf" || x.kind === "answersPdf") && x.status === "fill" && /was deleted/.test(x.note ?? "")).length;

                        const newQs = l.items.filter(i => i.kind === "question" && i.status === "new");
                        for (let at = 0; at < newQs.length; at += 200) {
                            const part = newQs.slice(at, at + 200).map(i => ({ id: randomUUID(), i }));
                            await tx.insert(questions).values(part.map(({ id, i }) => ({
                                id, image: i.data.image, answerType: "MCQ" as const, difficulty: "A" as const, questionType: "Extra" as const, lessonId: lessonId!,
                            })));
                            // A–D with none marked correct: the Drive has no answer key — admin chooses it later
                            await tx.insert(questionOptions).values(part.flatMap(({ id }) => ["A", "B", "C", "D"].map(o => ({
                                id: randomUUID(), questionId: id, answer: "", isCorrect: false, order: o,
                            }))));
                            const withAnswer = part.filter(({ i }) => i.data.answerImage || i.data.video);
                            if (withAnswer.length) {
                                await tx.insert(questionAnswers).values(withAnswer.map(({ id, i }) => ({
                                    id: randomUUID(), questionId: id, image: i.data.answerImage, video: i.data.video,
                                })));
                            }
                            done.questions += part.length;
                        }
                    }
                }
            }
            if (done.semesters) await tx.update(courses).set({ isHaveSemester: true }).where(eq(courses.id, course.id));
        });
    } catch (err) {
        // a course created just for this sync shouldn't stay behind empty
        if (createdCourse) await db.delete(courses).where(eq(courses.id, course.id)).catch(() => undefined);
        throw err;
    }

    const parts = [
        createdCourse && `course ${course.name}`,
        done.semesters && `${done.semesters} semester${done.semesters === 1 ? "" : "s"}`,
        done.chapters && `${done.chapters} chapter${done.chapters === 1 ? "" : "s"}`,
        done.lessons && `${done.lessons} lesson${done.lessons === 1 ? "" : "s"}`,
        done.pdfs && `${done.pdfs} PDF${done.pdfs === 1 ? "" : "s"}`,
        done.ideas && `${done.ideas} idea${done.ideas === 1 ? "" : "s"}`,
        done.questions && `${done.questions} question${done.questions === 1 ? "" : "s"}`,
        done.repaired && `${done.repaired} deleted file${done.repaired === 1 ? "" : "s"} replaced`,
    ].filter(Boolean);
    return SuccessResponse(res, {
        message: parts.length ? `Added to ${course.name}: ${parts.join(", ")}` : `${course.name} already has everything from the Drive`,
        courseId: course.id, createdCourse, added: done,
    });
};

// ── "Add to course" as a background job ────────────────────────────────────
// A big folder (thousands of questions) can take longer than a browser / proxy waits for one answer. So the page
// starts a job and asks how it's going every few seconds; the work goes on on the server whatever the browser does.
type SyncJob = { id: string; folderId: string; status: "running" | "done" | "failed"; result?: any; error?: string; startedAt: number; endedAt?: number };
const jobs = new Map<string, SyncJob>();
const JOB_KEEP_MS = 60 * 60 * 1000;
const forgetOldJobs = () => {
    const now = Date.now();
    jobs.forEach((j, id) => { if (j.endedAt && now - j.endedAt > JOB_KEEP_MS) jobs.delete(id); });
};

/** POST /api/admin/courses/drive-sync/apply-job (same body as /apply) → { jobId } at once */
export const startDriveSyncJob = async (req: Request, res: Response) => {
    forgetOldJobs();
    const folderId = String(req.body?.folderId ?? "");
    if (!folderId) throw new BadRequest("Choose a Drive folder");
    // the same folder is already being added: follow that job instead of starting a second one
    const running = [...jobs.values()].find((j) => j.folderId === folderId && j.status === "running");
    if (running) return SuccessResponse(res, { jobId: running.id, alreadyRunning: true });

    const job: SyncJob = { id: randomUUID(), folderId, status: "running", startedAt: Date.now() };
    jobs.set(job.id, job);
    // a copy of what the work needs from the request (the request itself ends now)
    const body = JSON.parse(JSON.stringify(req.body ?? {}));
    const user = (req as any).user;
    const host = req.get("host");
    const proto = req.get("x-forwarded-proto") || req.protocol;
    const jobReq: any = { body, user, params: {}, query: {}, protocol: proto, get: (h: string) => (h.toLowerCase() === "host" ? host : h.toLowerCase() === "x-forwarded-proto" ? proto : undefined) };
    let payload: any;
    const jobRes: any = { status() { return jobRes; }, json(b: any) { payload = b; return jobRes; } };
    applyDriveSync(jobReq, jobRes)
        .then(() => { job.status = "done"; job.result = payload?.data ?? payload; })
        .catch((err: any) => { job.status = "failed"; job.error = err?.message || "Something went wrong"; console.error("[drive-sync job]", err); })
        .finally(() => { job.endedAt = Date.now(); });
    return SuccessResponse(res, { jobId: job.id });
};

/** GET /api/admin/courses/drive-sync/jobs/:id → { status, result?, error?, seconds } */
export const getDriveSyncJob = async (req: Request, res: Response) => {
    const job = jobs.get(String(req.params.id));
    if (!job) throw new NotFound("This job isn't known (the server may have restarted) — preview again to see what's in the course");
    return SuccessResponse(res, {
        status: job.status, result: job.result ?? null, error: job.error ?? null,
        seconds: Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000),
    });
};
