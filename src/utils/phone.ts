// Phones are now saved with the country code (admin picks the country: "+201012345678", "+966512345678"), while
// older ones are local ("01012345678") or without the plus ("201012345678"). To link a student to a parent by
// phone whatever the format, compare the number's last 9 digits — the same for every format of one number
// (Egypt 0101 234 5678 → "012345678", Saudi 05 1234 5678 → "512345678").
import { eq, like, SQL } from "drizzle-orm";
import { AnyMySqlColumn } from "drizzle-orm/mysql-core";

/** The comparable part of a phone: its last 9 digits (all digits if shorter). */
export const phoneKey = (phone: string | null | undefined) => {
    const d = String(phone ?? "").replace(/\D/g, "");
    return d.length > 9 ? d.slice(-9) : d;
};

/** WHERE condition: `column` holds the same phone number as `phone`, in any of the formats above. */
export const samePhone = (column: AnyMySqlColumn, phone: string): SQL => {
    const key = phoneKey(phone);
    return key.length === 9 ? like(column, `%${key}`) : eq(column, phone);
};
