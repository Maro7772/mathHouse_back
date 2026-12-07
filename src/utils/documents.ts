// PDF or PowerPoint (.pptx): accepted everywhere a PDF is uploaded. Both are kept as they are (nothing installed or
// converted on the server); the student and teacher sites draw a .pptx inside the page, view only.
// Old .ppt files are refused — save them as .pptx or PDF.
import { BadRequest } from "../Errors/BadRequest";

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const isPdf = (mime: string | null | undefined, buf: Buffer) =>
    String(mime || "").toLowerCase() === "application/pdf" || buf.subarray(0, 5).toString("latin1") === "%PDF-";

/** A .pptx — a ZIP that has ppt/presentation.xml (browsers sometimes say "application/octet-stream" for it). */
export const isPptx = (buf: Buffer) => buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf.includes("ppt/presentation.xml");
/** An old .ppt (Office "OLE" file holding a "PowerPoint Document" stream). */
const isOldPpt = (buf: Buffer, mime: string, fileName: string) =>
    mime === "application/vnd.ms-powerpoint" || /\.ppt$/i.test(fileName)
    || (buf.length > 8 && buf.readUInt32BE(0) === 0xd0cf11e0 && buf.includes(Buffer.from("PowerPoint Document", "utf16le")));

/** A PDF or .pptx file → the extension to save it with. Anything else is refused. */
export function documentExt(buf: Buffer, mime?: string | null, fileName = ""): "pdf" | "pptx" {
    const m = String(mime || "").toLowerCase();
    if (isPdf(m, buf)) return "pdf";
    if (isPptx(buf)) return "pptx";
    if (isOldPpt(buf, m, fileName)) throw new BadRequest("Old PowerPoint (.ppt) files aren't supported — save it as .pptx or PDF");
    throw new BadRequest("The file must be a PDF or a PowerPoint (PPTX)");
}
