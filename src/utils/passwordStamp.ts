// Changing a password logs that account out everywhere.
//
// A login token carries `pv`, a short fingerprint of the account's password (of its stored hash) at login. Every
// request compares it with the account's password now: after the password changes (from any page: profile, admin
// editing the account, reset by email…) the old fingerprint no longer matches and that login is refused, so the
// person has to log in again with the new password. Other accounts are not touched.
// Tokens without `pv` (made before this, or "open the student's dashboard" tokens that last minutes) are not checked.
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "../models/connection";
import { admins } from "../models/schema/admin/admin";
import { teachers } from "../models/schema/admin/teacher";
import { Student } from "../models/schema/admin/Student";
import { parents } from "../models/schema/admin/parent";
import { UnauthorizedError } from "../Errors";
import type { Role } from "../types/custom";

/** the fingerprint of a stored password hash (the hash itself never goes in a token) */
export const passwordStamp = (storedHash: string | null | undefined) =>
    storedHash ? crypto.createHash("sha256").update(`pv:${storedHash}`).digest("hex").slice(0, 16) : "";

// accounts looked up a moment ago (a request rarely comes alone): a changed password is noticed within this time
const KEEP_MS = 20_000;
const cache = new Map<string, { stamp: string | null; at: number }>();

async function stampNow(role: Role, id: string): Promise<string | null> {
    const key = `${role}:${id}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < KEEP_MS) return hit.stamp;
    let hash: string | undefined;
    if (role === "admin" || role === "superadmin" || role === "driver") {
        const [a] = await db.select({ hash: admins.password, status: admins.status }).from(admins).where(eq(admins.id, id)).limit(1);
        hash = a && a.status !== "inactive" ? a.hash : undefined; // a deactivated admin is logged out too
    } else if (role === "teacher") {
        [{ hash } = { hash: undefined }] = await db.select({ hash: teachers.password }).from(teachers).where(eq(teachers.id, id)).limit(1);
    } else if (role === "student") {
        [{ hash } = { hash: undefined }] = await db.select({ hash: Student.password }).from(Student).where(eq(Student.id, id)).limit(1);
    } else if (role === "parent") {
        const [p] = await db.select({ hash: parents.password, status: parents.status }).from(parents).where(eq(parents.id, id)).limit(1);
        hash = p && p.status !== "inactive" ? p.hash : undefined; // a deactivated parent is logged out too
    } else {
        return null; // no password kept here for this kind of account: nothing to compare
    }
    // an account that is gone (deleted, or a deactivated admin): "" never matches a token's stamp, so its logins end
    const stamp = hash === undefined ? "" : passwordStamp(hash);
    cache.set(key, { stamp, at: Date.now() });
    if (cache.size > 5000) cache.delete(cache.keys().next().value!);
    return stamp;
}

/** refuses a login made before the account's password was changed */
export async function checkPasswordStamp(token: { id?: string; role?: Role; pv?: string }) {
    if (!token?.pv || !token.id || !token.role) return;
    const now = await stampNow(token.role, String(token.id));
    if (now === null) return; // not a kind of account kept with a password here
    if (now === "") throw new UnauthorizedError("This account is no longer active — please contact the admin");
    if (now !== token.pv) throw new UnauthorizedError("Your password was changed — please log in again");
}

/** forget what was looked up for an account (call after changing its password, so it takes effect at once) */
export const forgetPasswordStamp = (role: Role, id: string) => cache.delete(`${role}:${id}`);
