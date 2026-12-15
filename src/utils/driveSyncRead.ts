// How "Sync from Drive" reads a course folder: what is a chapter, a lesson, an idea, a question and an exam.
// Pure (no database): the same rules run on the Drive tree (driveSync.ts) and on a folder on disk (to test them).
//
// The course folders (E:\Website Final, uploaded as they are) look like this:
//   <Course>/
//     Chapter 2 Ratio and Proportion/               → chapter
//       Ch 2 Lesson 1 Ratio And Proportion Part 1/  → lesson
//         Ch 2 Lesson 1 … .pdf (+ older versions, a .pptx) → the lesson PDF: the one named most like the lesson
//         Ideas/First Idea - Cross Multiplication/  → idea: its PDF + video (the images are its slides)
//         Ideas/idea1/                              → idea: its video
//         16 June 2013 ACT/                         → question 16 (June 2013): the clean image ("Annotation…",
//                                                     "Slide…") is the question, the solved screenshot + the video
//                                                     are its answer
//         14 June 2016 ACT/First Method · Second Method/ → one question, an answer per method
//         16 december 2020 ACT/original · parallel/ → the question, and its parallel question
//     Chapter 17 Camp/December 2024/First Lecture …/ → Camp: chapter "December 2024", lesson "First Lecture …"
//     Advanced SAT/Chapter 2 Advanced Math/Lesson 2 …/ → chapter "Advanced SAT · Chapter 2 Advanced Math"
//     Middle 1/Unit 1/mid1-U1-L1- Proportion.pptx   → a folder of numbered decks: each file is a lesson
//     Exams/ · Exams ACT/ · …Practice Test…/        → exams (past papers): year / paper / question folders

// ── the tree ─────────────────────────────────────────────────────────────
export type DFile = { id: string; title: string; type: string; status: string; bunnyGuid: string | null; sourceUrl: string | null;
    /** a lesson PDF / PowerPoint: true = pictures of a Zoom class with the teacher's writing (the answers), false = clean (the session) */
    zoom?: boolean };
export type DFolder = { id: string; name: string; parentId: string | null; kids: DFolder[]; files: DFile[] };

// ── names ─────────────────────────────────────────────────────────────────
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export const natural = (a: string, b: string) => collator.compare(a ?? "", b ?? "");
export const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[_\-.:*()&,/\\[\]]+/g, " ")
    .replace(/^\s*done\s+/, "").replace(/\s+-?\s*done\s*$/, "").replace(/\s+/g, " ").trim();
const ROMAN: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4", v: "5", ll: "2" };
/** "ACT II" → "act2", "EST ll" → "est2", "Pre-EST" → "preest" */
export const courseKey = (s: string) => norm(s).split(" ").map(w => ROMAN[w] ?? w).join("");
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
    "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth"];
export const ORD: Record<string, number> = { "1st": 1, "2nd": 2, "3rd": 3, frist: 1, seconed: 2 };
ORDINALS.forEach((w, i) => { ORD[w] = i + 1; });
const ORD_RE = Object.keys(ORD).join("|");

/** Chapter / lesson numbers in a name: "Ch 1 L 3 …" → {ch:1,l:3}; "mid1-U2-L3- …" → {ch:2,l:3}; "2.5 Implicit …" →
 *  {ch:2,l:5}; "Lecture 01 - …", "L01_…", "First Lecture" → {l:1} */
export function numKey(name: string): { ch?: number; l?: number } {
    const raw = String(name ?? "").trim();
    const out: { ch?: number; l?: number } = {};
    const dotted = raw.match(/^(\d{1,2})\.(\d{1,2})(?!\d)/);
    if (dotted) return { ch: Number(dotted[1]), l: Number(dotted[2]) };
    const n = norm(name);
    const ch = n.match(/\b(?:ch|chapter|unit|u)\s*0*(\d+)/);
    if (ch) out.ch = Number(ch[1]);
    const l = n.match(/\b(?:l|lesson|lecture|lec)\s*0*(\d+)\b/) || n.match(/\bl0*(\d+)\b/);
    if (l) out.l = Number(l[1]);
    else {
        const o = n.match(new RegExp(`\\b(${ORD_RE})s?\\s+(?:lecture|lesson|day)\\b`)) || n.match(/\b(\d+)(?:st|nd|rd|th)\s+(?:lecture|lesson|day)\b/);
        if (o) out.l = ORD[o[1]] ?? Number(o[1]);
    }
    return out;
}
const STOP = new Set(["the", "and", "of", "ch", "chapter", "lesson", "lecture", "lec", "dsat", "sat", "est", "act", "camp",
    "part", "pt", "a", "an", "to", "in", "pdf", "ii", "ll", "done", "copy", "new"]);
const words = (s: string) => new Set(norm(s).split(" ").filter(w => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w) && !/^l\d+$/.test(w)));
/** 0…1: how many of the words two names share */
export const similar = (a: string, b: string) => {
    const A = words(a), B = words(b);
    if (!A.size || !B.size) return 0;
    let both = 0;
    A.forEach(w => { if (B.has(w)) both++; });
    return both / Math.max(A.size, B.size);
};
/** a name shown in the course: "Done - Ch 14 Lesson 2 …" / "… - done" → without "done" */
export const cleanName = (s: string) => String(s ?? "").replace(/^\s*done\s*[-–:]?\s*/i, "").replace(/\s*[-–]?\s*done\s*$/i, "")
    .replace(/\s+/g, " ").trim().slice(0, 255);

// ── what a folder / file is ─────────────────────────────────────────────
export const isIdeas = (f: DFolder) => /^(the\s)?(ideas?|ldeas?|old ideas?)$/.test(norm(f.name));
export const isOld = (f: DFolder) => /\bold\b/.test(norm(f.name));
export const isHw = (f: DFolder) => /^(h\s?w|homework)\b/.test(norm(f.name));
/** "Exams", "Exams ACT", "exams SAT", "AIST-Math-Practice Test 1" */
export const isExams = (f: DFolder) => /^(\w+\s)?(exams?|tests?)(\s\w+)?$/.test(norm(f.name)) || /\bpractice\s?tests?\s*\d*$/.test(norm(f.name));
export const isCamp = (f: DFolder) => /\bcamp\b/.test(norm(f.name));
export const isSubjects = (f: DFolder) => /\bsubjects?\b/.test(norm(f.name));
const isPdfsFolder = (f: DFolder) => /^(pdfs?|slides|pptx?|old)$/.test(norm(f.name));
const isChapterName = (s: string) => /^(ch|chapter|unit)\s*\d+/.test(norm(s));
const isLessonName = (s: string) => {
    const k = numKey(s);
    return k.l != null || /\b(lessons?|lectures?|lec)\b/.test(norm(s));
};
export const images = (f: DFolder) => f.files.filter(x => x.type === "image");
/** a PowerPoint is a "document" in the Drive, used like a PDF */
export const isSlidesFile = (x: DFile) => x.type === "document" && /\.pptx?(\?|#|$)/i.test(x.sourceUrl || "");
/** PDFs and PowerPoints */
export const pdfs = (f: DFolder) => f.files.filter(x => x.type === "pdf" || isSlidesFile(x));
export const videos = (f: DFolder) => f.files.filter(x => x.type === "video");
const media = (f: DFolder) => images(f).length + videos(f).length;
export const isAnswerName = (t: string) => /\b(solutions?|answers?|sol|ans)\b/.test(norm(t)) || / a$/.test(norm(t));
export const hasAnyFile = (f: DFolder): boolean => f.files.length > 0 || f.kids.some(hasAnyFile);
const plural = (n: number, w: string, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;

/** a video that can be linked: in the video library and sent (students can watch it once it's processed). `lib` is the
 *  library's own status of each video (1 uploaded … 4 finished) — it counts even if the Drive hasn't heard back yet */
export type VideoCheck = (v: DFile) => boolean;
export const videoCheck = (lib: Map<string, number> | null): VideoCheck => (v) => {
    if (!v.bunnyGuid) return false;
    if (["ready", "processing", "uploaded"].includes(v.status)) return true;
    const s = lib?.get(v.bunnyGuid);
    return v.status !== "failed" && s != null && s >= 1 && s <= 4;
};

// ── question folders ─────────────────────────────────────────────────────
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_ENUM = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
export type Month = typeof MONTH_ENUM[number];
/** "16 June 2013 ACT" → {year:2013, month:"Jun"}; "3 2015-2016 ACT" → {year:2015}; "Octoper" → Oct */
export function examDate(name: string): { year: number | null; month: Month | null } {
    const n = norm(name);
    const y = n.match(/\b(19[89]\d|20[0-4]\d)\b/);
    const m = n.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/);
    return { year: y ? Number(y[1]) : null, month: m ? MONTH_ENUM[MONTHS.indexOf(m[1])] : null };
}
/** a screenshot taken while solving (the class recording) — the clean question image is an annotation / slide / capture */
const isShot = (x: DFile) => /^screen\s?shot/i.test(x.title);
const isClean = (x: DFile) => /^(annotation|slide|capture|q\b|question)/i.test(x.title);
/** the question image and the solved images of a folder */
function splitImages(imgs: DFile[]) {
    const notShots = imgs.filter(i => !isShot(i) && !isAnswerName(i.title));
    const question = imgs.find(isClean) ?? notShots[0] ?? imgs.filter(isShot)[0] ?? null;
    return { question, solved: imgs.filter(i => i !== question) };
}
/** "First Method", "Second method - parallel", "original 2" → an order */
const methodRank = (s: string) => {
    const n = norm(s);
    if (/^original\b/.test(n)) return 100 + Number(n.match(/\d+/)?.[0] ?? 1);
    const o = n.match(new RegExp(`\\b(${ORD_RE})\\b`));
    if (o) return 200 + ORD[o[1]];
    const d = n.match(/\d+/);
    return d ? 200 + Number(d[0]) : 900;
};
const byRank = (rank: (s: string) => number) => (a: { name: string }, b: { name: string }) => rank(a.name) - rank(b.name) || natural(a.name, b.name);
const isParallel = (f: DFolder) => /\bparallel\b/.test(norm(f.name));

export type Answer = { image: DFile | null; video: DFile | null };
export type Q = { label: string; image: DFile | null; answers: Answer[]; parallel: boolean; year: number | null; month: Month | null };
export type Idea = { name: string; pdf: DFile | null; video: DFile | null };
export type Skip = { name: string; why: string };

/** a question folder: its files (and method / original / parallel sub-folders) → the question, and its parallels */
function readQuestion(outer: DFolder, ok: VideoCheck, skipped: Skip[]): Q[] {
    const date = examDate(outer.name);
    const label = cleanName(outer.name);
    // the folder's own files, then each method / original folder, in order — also inside a folder wrapped in one more
    // ("14 December 2008 ACT/14 december 2008/original …"); "parallel" folders are questions of their own
    const parts: DFolder[] = [];
    const parallels: DFolder[] = [];
    let tooDeep = 0;
    // not one question: a paper kept as slides ("October 2022 Sec 4/Slide1 … Slide39") — a question per slide; a folder
    // of class recordings ("Records", 58 videos) — left out
    if (images(outer).length >= 8 && videos(outer).length <= 1) {
        return images(outer).map(img => ({ label: `${label} · ${img.title}`, image: img, answers: [], parallel: false, ...date }));
    }
    const allVideos = (f: DFolder): number => videos(f).length + f.kids.reduce((n, s) => n + allVideos(s), 0);
    if (allVideos(outer) > 12) {
        skipped.push({ name: label, why: `${allVideos(outer)} videos — class recordings, not one question` });
        return [];
    }
    // a folder named like the question itself ("51 December 2012 ACT/51 december 2012/original 1 …") beside method
    // folders is an older copy of the same question: left out
    const sameName = (s: DFolder) => norm(outer.name).startsWith(norm(s.name)) || norm(s.name).startsWith(norm(outer.name));
    let oldCopies = 0;
    const collect = (f: DFolder, depth: number) => {
        if (media(f) > 0) parts.push(f);
        const kids = [...f.kids].filter(hasAnyFile).sort(byRank(methodRank));
        const hasMethods = kids.some(s => METHOD.test(norm(s.name)));
        for (const s of kids) {
            if (depth === 0 && hasMethods && sameName(s)) { oldCopies++; continue; }
            if (depth >= 3) { tooDeep++; continue; }
            if (isParallel(s)) { parallels.push(s); if (s.kids.some(hasAnyFile)) tooDeep++; continue; }
            collect(s, depth + 1);
        }
    };
    collect(outer, 0);
    const notReady: string[] = [];
    const answersOf = (p: DFolder, question: DFile | null): Answer[] => {
        const solved = images(p).filter(i => i !== question);
        const vids = videos(p).filter(v => { if (ok(v)) return true; notReady.push(v.title); return false; });
        if (!vids.length) return solved.length ? [{ image: solved[solved.length - 1], video: null }] : [];
        // the first video gets the last (most worked) solved image, the others the solved images left, in order
        const left = solved.slice(0, -1);
        return vids.map((v, i) => ({ video: v, image: i === 0 ? solved[solved.length - 1] ?? null : left[i - 1] ?? null }));
    };
    const out: Q[] = [];
    if (parts.length) {
        const question = parts.map(p => splitImages(images(p)).question).find(Boolean) ?? null;
        const clean = parts.map(p => images(p).find(isClean)).find(Boolean) ?? question;
        // the same video (same file name) kept in two folders is one answer
        const seenVideo = new Set<string>();
        const answers = parts.flatMap(p => answersOf(p, clean)).filter(a => {
            if (!a.video) return true;
            const t = norm(a.video.title);
            if (seenVideo.has(t)) return false;
            seenVideo.add(t);
            return true;
        });
        out.push({ label, image: clean, answers, parallel: false, ...date });
    }
    for (const p of parallels) {
        const { question } = splitImages(images(p));
        out.push({ label: `${label} · ${cleanName(p.name)}`, image: question, answers: answersOf(p, question), parallel: true, ...date });
    }
    if (notReady.length) skipped.push({ name: label, why: `${plural(notReady.length, "video")} not ready yet (still uploading or failed) — Sync again later` });
    if (oldCopies) skipped.push({ name: label, why: "an older copy of the question inside its folder (beside its method folders) — left out" });
    if (tooDeep) skipped.push({ name: label, why: `${plural(tooDeep, "folder")} too deep inside a question folder` });
    return out.filter(q => q.image || q.answers.length);
}

// ── lessons ──────────────────────────────────────────────────────────────
export type Content = { lessonPdf: DFile | null; answersPdf: DFile | null; ideas: Idea[]; questions: Q[]; skipped: Skip[] };

/** "Intro" first, then "First Idea", "idea 2", "Idea 10" … in their order */
const ideaRank = (s: string) => {
    const n = norm(s);
    if (/^(intro|introduction|explanation)\b/.test(n)) return 0;
    const o = n.match(new RegExp(`\\b(${ORD_RE})\\b`));
    if (o) return ORD[o[1]];
    const d = n.match(/\b(?:ideas?|ldeas?|idae)?\s*0*(\d+)\b/);
    return d ? Number(d[1]) : 500;
};
const IDEA_NAME = /\b(ideas?|ldeas?|idae|introduction|intro|examples?|whole lectures?|explanation|summary)\b/;
const isQuestionName = (s: string) => /^\s*\d+\b/.test(s) || /\b(19[89]\d|20[0-4]\d)\b/.test(s) || /\b(test|sec|q)\s*\d/.test(norm(s));

/** the lesson file of a lesson folder: the one named most like the lesson (a PDF before a PowerPoint when as close) */
function pickLessonPdf(lessonName: string, files: DFile[]) {
    const isPdf = (f: DFile) => (f.type === "pdf" ? 1 : 0);
    return [...files].sort((a, b) => similar(lessonName, b.title) - similar(lessonName, a.title) || isPdf(b) - isPdf(a))[0] ?? null;
}

export function readLesson(folder: DFolder, ok: VideoCheck): Content {
    const c: Content = { lessonPdf: null, answersPdf: null, ideas: [], questions: [], skipped: [] };
    const notReady = (v: DFile) => c.skipped.push({ name: v.title, why: v.status === "failed" ? "video failed to process" : "video not ready yet (still uploading) — Sync again later" });
    const ideaOf = (name: string, f: DFolder): Idea[] => {
        const pdf = f.files.find(x => x.type === "pdf") ?? pdfs(f)[0] ?? null;
        const vids = videos(f).filter(v => { if (ok(v)) return true; notReady(v); return false; });
        if (!vids.length) return pdf ? [{ name, pdf, video: null }] : [];
        return vids.map((v, i) => ({ name: i ? `${name} (${i + 1})` : name, pdf: i ? null : pdf, video: v }));
    };

    // the lesson's own files
    const decks = pdfs(folder);
    const hw = decks.filter(p => /\b(h\s?w|homework)\b/.test(norm(p.title)) && !isAnswerName(p.title));
    hw.forEach(p => c.skipped.push({ name: p.title, why: "homework PDF — a lesson has no place for it (add its questions in an H.W folder)" }));
    // the session is the clean file, the answers are the one with the teacher's writing (pictures of the Zoom class,
    // Zoom's tools on the slides) — PDF or PowerPoint alike; a file named "answers" is the answers too
    const named = decks.filter(p => !hw.includes(p) && isAnswerName(p.title));
    const zoom = decks.filter(p => !hw.includes(p) && !named.includes(p) && p.zoom === true);
    const answers = [...named, ...zoom];
    const main = decks.filter(p => !hw.includes(p) && !answers.includes(p));
    c.lessonPdf = pickLessonPdf(folder.name, main);
    c.answersPdf = pickLessonPdf(folder.name, named.length ? named : zoom);
    const otherDecks = [...main, ...answers].filter(p => p !== c.lessonPdf && p !== c.answersPdf);
    if (otherDecks.length) c.skipped.push({ name: otherDecks.map(p => p.title).join(" · "), why: `other version${otherDecks.length === 1 ? "" : "s"} of the lesson files — session: "${c.lessonPdf?.title ?? "none"}", answers: "${c.answersPdf?.title ?? "none"}"` });
    // videos of the lesson itself ("Whole Lecture", or a class recording cut in parts: "video1142268573" → "Part 1")
    const generic = (t: string) => /^(video|zoom|gmt|recording|audio)?[\d\s_.-]+$/i.test(t.trim());
    videos(folder).forEach((v, i, all) => c.ideas.push(...ideaOf(generic(v.title) ? (all.length > 1 ? `Part ${i + 1}` : "Whole Lecture") : cleanName(v.title), { ...folder, files: [v] })));
    if (images(folder).length) c.skipped.push({ name: plural(images(folder).length, "image"), why: "images straight in the lesson folder (slides) — not used" });
    folder.files.filter(x => !["pdf", "video", "image"].includes(x.type) && !isSlidesFile(x))
        .forEach(x => c.skipped.push({ name: x.title, why: `${x.type} file` }));

    const readIdeas = (k: DFolder) => {
        const subs = k.kids.filter(hasAnyFile);
        // own files: a PDF and a video with the same name are one idea; the deck of all the ideas is left out when
        // each idea has its own folder
        const own = [...pdfs(k), ...videos(k)];
        const byName = new Map<string, Idea>();
        for (const f of own) {
            if (f.type !== "video" && subs.length) { c.skipped.push({ name: f.title, why: "slides of all the ideas — each idea's folder has its own" }); continue; }
            if (f.type === "video" && !ok(f)) { notReady(f); continue; }
            const key = norm(f.title);
            const idea = byName.get(key) ?? { name: cleanName(f.title), pdf: null, video: null };
            if (f.type !== "video" && !idea.pdf) idea.pdf = f;
            if (f.type === "video" && !idea.video) idea.video = f;
            byName.set(key, idea);
        }
        const found: Idea[] = [...byName.values()];
        for (const s of subs) {
            if (isOld(s)) { c.skipped.push({ name: `${k.name} / ${s.name}`, why: "old ideas — left out" }); continue; }
            if (!s.files.length && s.kids.length) { found.push(...readIdeas(s)); continue; } // Ideas/Ideas/…
            const got = ideaOf(cleanName(s.name), s);
            if (!got.length) c.skipped.push({ name: `${k.name} / ${s.name}`, why: "no PDF or video (images only)" });
            found.push(...got);
            if (s.kids.some(hasAnyFile)) c.skipped.push({ name: `${k.name} / ${s.name}`, why: "folders inside an idea folder — not read" });
        }
        return found.sort(byRank(ideaRank));
    };

    for (const k of folder.kids.filter(hasAnyFile)) {
        // a copy of the lesson kept inside it ("Chapter 7 …/Chapter 7 …/12 March 2018 …"): its content is this lesson's
        if (!isIdeas(k) && !isHw(k) && !isQuestionName(k.name) && k.kids.filter(s => isLeaf(s) && isQuestionName(s.name)).length >= 2) {
            const sub = readLesson(k, ok);
            c.ideas.push(...sub.ideas);
            c.questions.push(...sub.questions);
            c.skipped.push(...sub.skipped);
            if (sub.lessonPdf) c.skipped.push({ name: `${k.name} / ${sub.lessonPdf.title}`, why: "a PDF in a folder inside the lesson — the lesson's own PDF is used" });
            continue;
        }
        if (isIdeas(k)) {
            if (isOld(k)) { c.skipped.push({ name: k.name, why: "old ideas — left out" }); continue; }
            c.ideas.push(...readIdeas(k));
            continue;
        }
        if (isHw(k)) {
            // HW + Solutions sub-folders, paired by order; or images straight in the folder (no solutions)
            const sol = k.kids.find(s => isAnswerName(s.name));
            const qs = k.kids.find(s => s !== sol && images(s).length) ?? (images(k).length ? k : null);
            const qImgs = qs ? images(qs) : [];
            const aImgs = sol ? images(sol) : [];
            qImgs.forEach((img, i) => c.questions.push({ label: `${k.name} · Q${i + 1}`, image: img, answers: aImgs[i] ? [{ image: aImgs[i], video: null }] : [], parallel: false, ...examDate(k.name) }));
            if (aImgs.length > qImgs.length) c.skipped.push({ name: k.name, why: `${aImgs.length - qImgs.length} solution image(s) without a question image` });
            continue;
        }
        const imgs = images(k);
        const hasMethods = k.kids.some(s => media(s) > 0);
        // an idea folder (its images are its slides): "28th Idea - …", "Introduction …", "Whole Lecture"
        if (IDEA_NAME.test(norm(k.name)) && !isQuestionName(k.name)) {
            if (k.kids.some(s => media(s) > 0) && !k.files.length) {
                // "Whole Lecture/Whole Lecture 1, 2 …"
                for (const s of k.kids.sort(byRank(ideaRank))) c.ideas.push(...ideaOf(cleanName(s.name), s));
                continue;
            }
            const got = ideaOf(cleanName(k.name), k);
            if (got.length) c.ideas.push(...got);
            else c.skipped.push({ name: k.name, why: `${plural(imgs.length, "image")} and no PDF or video — not a question or an idea` });
            continue;
        }
        if (imgs.length || hasMethods || (videos(k).length && isQuestionName(k.name))) {
            c.questions.push(...readQuestion(k, ok, c.skipped));
            continue;
        }
        // a folder of slides only ("المسائل اللي محتاجه تتحل") or a PDF / video only
        if (!videos(k).length && !k.files.some(x => x.type === "pdf")) {
            c.skipped.push({ name: k.name, why: k.files.length ? "slides only (.pptx), no images or video — not a question or an idea" : "folders too deep inside a lesson" });
            continue;
        }
        c.ideas.push(...ideaOf(cleanName(k.name), k));
    }
    return c;
}

// ── the course ───────────────────────────────────────────────────────────
export type ReadLessonNode = { folder: DFolder; name: string; content: Content; /** a lesson made from one file */ single?: DFile };
/** name: the chapter's name; null → lessons straight in the course / semester (their chapter is found by number).
 *  nested: inside another folder ("Advanced SAT · Chapter 2 …"): matched by name only, not by its number */
export type ReadChapter = { name: string | null; nested: boolean; lessons: ReadLessonNode[] };
export type ReadSection = { kind: "subjects" | "camp"; chapters: ReadChapter[] };
export type ExamPaper = { name: string; path: string; folder: DFolder; pdf: DFile | null; answersPdf: DFile | null; questions: Q[]; skipped: Skip[] };
export type ReadCourse = { sections: ReadSection[]; exams: ExamPaper[]; skipped: Skip[] };

const METHOD = /\b(methods?|metho|original|parallel|solution|part)\b/;
/** a lesson's own content: a PDF / slides / video, or an Ideas / H.W folder */
const ownLessonContent = (f: DFolder) => pdfs(f).length > 0 || videos(f).length > 0 || f.kids.some(k => isIdeas(k) || isHw(k));
/** a lesson-named folder with folders of its own inside ("Ch 2 Lesson 1 …/…", "First Lecture camp …/idea 1") */
const isLessonKid = (k: DFolder) => isLessonName(k.name) && !/\bwhole lectures?\b/.test(norm(k.name)) && (k.kids.some(hasAnyFile) || pdfs(k).length > 0);
/** a folder of lessons ("December 2024/First Lecture …") */
const isLessonsContainer = (k: DFolder) => {
    const kids = k.kids.filter(hasAnyFile);
    if (kids.some(s => isLessonKid(s) || ((pdfs(s).length > 0 || s.kids.some(x => isIdeas(x) || isHw(x))) && s.kids.some(hasAnyFile)))) return true;
    // lectures holding their PDF ("July 2023/First Lecture 10-7-2023 ACT/….pdf"), not idea folders
    const withPdf = kids.filter(s => pdfs(s).length && !IDEA_NAME.test(norm(s.name)) && !isQuestionName(s.name.replace(/\d{1,2}-\d{1,2}-\d{4}/, "")));
    return withPdf.length >= 2 && withPdf.length >= kids.length / 2;
};
/** a question / idea folder: media of its own or in its method folders, nothing deeper */
const isLeaf = (k: DFolder) => !k.kids.some(s => s.kids.some(hasAnyFile)) && (media(k) > 0 || k.kids.some(s => media(s) > 0));

/** a folder that holds a lesson (not a chapter of lessons) */
function isLessonFolder(f: DFolder): boolean {
    if (isIdeas(f) || isHw(f) || fileLessons(f)) return false;
    const kids = f.kids.filter(hasAnyFile);
    const lessonish = kids.filter(k => !isIdeas(k) && !isHw(k) && (isLessonKid(k) || isLessonsContainer(k)));
    if (lessonish.length && lessonish.length >= kids.length / 2) return false;
    if (ownLessonContent(f)) return true;
    const leaves = kids.filter(isLeaf);
    return leaves.length > 0 && leaves.length >= kids.length / 2;
}
/** a folder whose files are numbered lessons ("mid1-U1-L1- Proportion.pptx", "L2 …pdf"), and nothing else */
function fileLessons(f: DFolder) {
    const decks = pdfs(f);
    if (decks.length < 2 || f.kids.some(hasAnyFile)) return null;
    const nums = decks.map(d => numKey(d.title).l);
    if (nums.some(n => n == null) || new Set(nums).size < decks.length * 0.8) return null;
    return [...decks].sort((a, b) => (numKey(a.title).l! - numKey(b.title).l!) || natural(a.title, b.title));
}

export function readCourse(top: DFolder, ok: VideoCheck): ReadCourse {
    const sections: ReadSection[] = [];
    const exams: ExamPaper[] = [];
    const skipped: Skip[] = [];
    const section = (kind: "subjects" | "camp") => {
        let s = sections.find(x => x.kind === kind);
        if (!s) { s = { kind, chapters: [] }; sections.push(s); }
        return s;
    };
    const chapterIn = (s: ReadSection, name: string | null, nested: boolean) => {
        let c = s.chapters.find(x => x.name === name);
        if (!c) { c = { name, nested, lessons: [] }; s.chapters.push(c); }
        return c;
    };
    /** PDFs kept one folder up from the lessons (a copy of a lesson PDF): the PDF of the one lesson named like it,
     *  if that lesson has none; a copy of a PDF the lesson already has is left out quietly. Returns the files left. */
    const useLoose = (s: ReadSection, files: DFile[]) => files.filter(x => {
        if (x.type !== "pdf" && !isSlidesFile(x)) return true;
        const same = s.chapters.flatMap(c => c.lessons).filter(l => norm(l.folder.name) === norm(x.title) || similar(l.folder.name, x.title) === 1);
        if (same.length !== 1) return true;
        same[0].content.lessonPdf ??= x;
        return false;
    });
    const lessonOf = (f: DFolder): ReadLessonNode => ({ folder: f, name: cleanName(f.name), content: readLesson(f, ok) });
    const fileLesson = (parent: DFolder, d: DFile): ReadLessonNode => ({
        folder: { ...parent, id: `${parent.id}:${d.id}`, name: d.title, kids: [], files: [d] }, name: cleanName(d.title), single: d,
        content: { lessonPdf: d, answersPdf: null, ideas: [], questions: [], skipped: [] },
    });

    /** a folder of exams (any depth): every folder that holds question folders (or a PDF) is a paper */
    /** a paper kept as its slides ("April 2016 US Sec 3/Slide1 … Slide21"): one question per slide, no video */
    const isSlidesPaper = (k: DFolder) => !k.kids.some(hasAnyFile) && !videos(k).length && images(k).length >= 5;
    /** the paper's name from its folders below the exams folder: "2016 / April 2016 / image / April 2016 US Sec 3" →
     *  "April 2016 US Sec 3" (a part the next one repeats, and "image" folders, are left out) */
    // "December 2010 ACT", "2016 / Mar / USA" and "March 2016 / USA / subjects" → "December 2010", "March 2016 · USA":
    // the date first, then what else tells the paper apart (the same paper in two exam folders gets the same name)
    const GENERIC = /^(images?|slides?|pics?|pictures?|subjects?|assistant|exams?|done|act|sat|dsat|est|ii|i|ll|math|maths|pdfs?)$/;
    const DATE_WORDS = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(19[89]\d|20[0-4]\d)\b/gi;
    const FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const paperName = (here: string[]) => {
        const parts = (here.length > 1 ? here.slice(1) : here).map(cleanName).filter(Boolean);
        const d = examDate(parts.join(" "));
        if (!d.year || !d.month) {
            const kept = parts.filter((p, i) => !GENERIC.test(norm(p)) && !parts.slice(i + 1).some(q => ` ${norm(q)} `.includes(` ${norm(p)} `)));
            return (kept.length ? kept : parts).join(" · ").slice(0, 255) || cleanName(here[here.length - 1]);
        }
        const rest = parts
            .map(p => norm(p.replace(DATE_WORDS, " ")).split(" ").filter(w => w && !GENERIC.test(w)).join(" "))
            .filter(Boolean)
            .map(p => p.replace(/\b(?:sec|section)\s*(\d+)\b/g, "Sec $1").replace(/\b(us|usa|int|q)\b/g, m => m.toUpperCase()).replace(/^./, c => c.toUpperCase()));
        // a part repeated by a later one ("INT" · "INT Sec 3") is left out
        const kept = rest.filter((p, i) => !rest.slice(i + 1).some(q => ` ${q.toLowerCase()} `.includes(` ${p.toLowerCase()} `)));
        return [`${FULL[MONTH_ENUM.indexOf(d.month)]} ${d.year}`, ...kept].join(" · ").slice(0, 255);
    };
    const readExams = (f: DFolder, path: string[]) => {
        const here = [...path, f.name];
        if (isSlidesPaper(f)) {
            const name = paperName(here);
            exams.push({
                name, path: here.join(" / "), folder: f, pdf: pdfs(f)[0] ?? null, answersPdf: null, skipped: [],
                // labelled by its folder and slide ("April 2016 US Sec 3 · Slide4"): a copy of this folder elsewhere isn't added twice
                questions: images(f).map((img) => ({ label: `${cleanName(f.name)} · ${img.title}`, image: img, answers: [], parallel: false, ...examDate(here.join(" ")) })),
            });
            return;
        }
        const questionKids = f.kids.filter(k => (media(k) > 0 && !isSlidesPaper(k)) || k.kids.some(s => media(s) > 0 && METHOD.test(norm(s.name))));
        const isPaper = questionKids.length > 0 && questionKids.length >= f.kids.filter(hasAnyFile).length / 2;
        if (isPaper || (!f.kids.length && hasAnyFile(f))) {
            const sk: Skip[] = [];
            const decks = pdfs(f);
            const answers = decks.filter(d => isAnswerName(d.title));
            const paper: ExamPaper = {
                name: paperName(here), path: here.join(" / "), folder: f,
                pdf: pickLessonPdf(f.name, decks.filter(d => !answers.includes(d))), answersPdf: answers[0] ?? null,
                questions: [], skipped: sk,
            };
            for (const k of f.kids.filter(hasAnyFile)) {
                if (isSlidesPaper(k) || (!media(k) && k.kids.some(hasAnyFile) && !k.kids.some(s => media(s) > 0 && METHOD.test(norm(s.name))))) readExams(k, here);
                else if (media(k) > 0 || k.kids.some(s => media(s) > 0)) paper.questions.push(...readQuestion(k, ok, sk));
                else sk.push({ name: k.name, why: "not a question folder" });
            }
            if (images(f).length && !paper.questions.length) {
                // a test of screenshots straight in the folder ("AIST-Math-Practice-Test"): one question per image
                images(f).forEach((img, i) => paper.questions.push({ label: `${paper.name} · Q${i + 1}`, image: img, answers: [], parallel: false, ...examDate(f.name) }));
            }
            exams.push(paper);
            return;
        }
        for (const k of f.kids) readExams(k, here);
    };

    /** the folders inside a chapter / group: lessons, or chapters further down */
    const walk = (s: ReadSection, f: DFolder, chapter: string | null, nested: boolean) => {
        const files = fileLessons(f);
        if (files) {
            const c = chapterIn(s, chapter ?? cleanName(f.name), nested);
            files.forEach(d => c.lessons.push(fileLesson(f, d)));
            return;
        }
        const strays: DFolder[] = [];
        for (const k of f.kids.filter(hasAnyFile)) {
            if (isExams(k)) { readExams(k, []); continue; }
            // question folders straight in a chapter (beside its lessons): together, a lesson "Extra Questions"
            if (chapter != null && isLeaf(k) && !pdfs(k).length && /^\s*\d+\s/.test(k.name) && !isLessonName(k.name)) { strays.push(k); continue; }
            if (isPdfsFolder(k)) { skipped.push({ name: `${f.name} / ${k.name}`, why: "a folder of PDFs / slides outside the lessons — not used" }); continue; }
            if (isIdeas(k)) {
                // ideas kept beside the lessons of a chapter: a lesson "Ideas" in that chapter
                if (chapter == null) { skipped.push({ name: k.name, why: "ideas folder outside any chapter or lesson" }); continue; }
                const node = lessonOf(k);
                node.content = readLesson({ ...k, name: "Ideas", kids: [k] }, ok);
                node.name = "Ideas";
                chapterIn(s, chapter, nested).lessons.push(node);
                continue;
            }
            if (isHw(k)) { skipped.push({ name: k.name, why: "H.W folder outside a lesson" }); continue; }
            if (!fileLessons(k) && isLessonFolder(k)) { chapterIn(s, chapter, nested).lessons.push(lessonOf(k)); continue; }
            if (k.kids.some(hasAnyFile) || fileLessons(k)) {
                // a chapter (or a group of chapters, or a Camp month) further down
                const name = chapter == null ? cleanName(k.name) : `${chapter} · ${cleanName(k.name)}`;
                walk(s, k, name, nested || chapter != null);
                continue;
            }
            skipped.push({ name: `${f.name} / ${k.name}`, why: `${plural(k.files.length, "file")} with no PDF or video — not used` });
        }
        if (strays.length) {
            const holder: DFolder = { ...f, id: `${f.id}:questions`, name: "Extra Questions", kids: strays, files: [] };
            chapterIn(s, chapter, nested).lessons.push({ folder: holder, name: "Extra Questions", content: readLesson(holder, ok) });
        }
        if (chapter != null && !files) {
            const loose = useLoose(s, f.files);
            if (loose.length) skipped.push({ name: `${f.name}: ${loose.map(x => x.title).join(" · ").slice(0, 200)}`, why: `${plural(loose.length, "file")} straight in a chapter folder — not part of a lesson` });
        }
    };

    for (const k of top.kids.filter(hasAnyFile)) {
        if (isExams(k)) { readExams(k, []); continue; }
        if (isCamp(k) && !isLessonFolder(k)) {
            // Camp: its months / lectures → chapters / lessons of the Camp semester
            const s = section("camp");
            const lectures = k.kids.filter(hasAnyFile);
            if (lectures.length && lectures.every(isLessonFolder)) walk(s, k, cleanName(k.name), false);
            else walk(s, k, null, false);
            const rest = useLoose(s, k.files);
            if (rest.length) skipped.push({ name: `${k.name}: ${rest.map(x => x.title).join(" · ").slice(0, 200)}`, why: "files straight in the Camp folder — not part of a lesson" });
            continue;
        }
        if (isSubjects(k) && !isLessonFolder(k)) { walk(section("subjects"), k, null, false); continue; }
        const s = section("subjects");
        if (isIdeas(k) || isHw(k)) { skipped.push({ name: k.name, why: "not inside a chapter or lesson folder" }); continue; }
        if (fileLessons(k)) { walk(s, k, cleanName(k.name), false); continue; }
        if (isLessonFolder(k) && !isChapterName(k.name)) { chapterIn(s, null, false).lessons.push(lessonOf(k)); continue; }
        if (isLessonFolder(k)) {
            // a chapter folder that is itself one lesson: named after its lesson PDF ("Ch 7 Lesson 1 …") if it has one
            const node = lessonOf(k);
            const deck = pdfs(k).find(d => isLessonName(d.title));
            if (deck) node.name = cleanName(deck.title);
            chapterIn(s, cleanName(k.name), false).lessons.push(node);
            continue;
        }
        if (isLessonFolder(k)) {
            // a chapter folder that is itself one lesson: named after its lesson PDF ("Ch 7 Lesson 1 …") if it has one
            const node = lessonOf(k);
            const deck = pdfs(k).find(d => isLessonName(d.title));
            if (deck) node.name = cleanName(deck.title);
            chapterIn(s, cleanName(k.name), false).lessons.push(node);
            continue;
        }
        walk(s, k, cleanName(k.name), false);
    }
    if (top.files.length) skipped.push({ name: top.files.map(x => x.title).join(" · ").slice(0, 200), why: "files straight in the course folder" });
    // lessons in their order: by number ("Lesson 3", "L03", "Third Lecture", "2.5"), then by name
    const lessonRank = (l: ReadLessonNode) => numKey(l.name).l ?? numKey(l.folder.name).l ?? 999;
    sections.forEach(s => s.chapters.forEach(c => c.lessons.sort((a, b) => lessonRank(a) - lessonRank(b) || natural(a.name, b.name))));
    // exams (past papers): a chapter "Past Exams", a lesson per paper (its PDF, a question per question folder), in date
    // order. The same paper kept in two exam folders is one lesson; a question already there isn't added twice.
    const papers = new Map<string, ReadLessonNode>();
    const seen = new Map<string, Set<string>>();
    for (const e of exams) {
        if (!e.questions.length && !e.pdf) { skipped.push({ name: e.path, why: "an exam folder with no questions or PDF" }); continue; }
        const key = norm(e.name);
        let node = papers.get(key);
        if (!node) {
            node = { folder: e.folder, name: e.name, content: { lessonPdf: e.pdf, answersPdf: e.answersPdf, ideas: [], questions: [], skipped: [] } };
            papers.set(key, node);
            seen.set(key, new Set());
        } else {
            node.content.lessonPdf ??= e.pdf;
            node.content.answersPdf ??= e.answersPdf;
            node.content.skipped.push({ name: e.path, why: "the same paper in another exam folder — joined into this one" });
        }
        const labels = seen.get(key)!;
        for (const q of e.questions) {
            const l = norm(q.label);
            if (labels.has(l)) continue;
            labels.add(l);
            node.content.questions.push(q);
        }
        node.content.skipped.push(...e.skipped);
    }
    if (papers.size) {
        const when = (n: ReadLessonNode) => { const d = examDate(n.name); return (d.year ?? 9999) * 100 + (d.month ? MONTH_ENUM.indexOf(d.month) : 99); };
        const list = [...papers.values()].sort((a, b) => when(a) - when(b) || natural(a.name, b.name));
        section("subjects").chapters.push({ name: "Past Exams", nested: false, lessons: list });
    }
    sections.forEach(s => { s.chapters = s.chapters.filter(c => c.lessons.length); });
    return { sections: sections.filter(s => s.chapters.length), exams, skipped };
}
