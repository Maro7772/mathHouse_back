// Phones are now saved with the country code (admin picks the country: "+201012345678", "+966512345678"), while
// older ones are local ("01012345678"), without the plus ("201012345678"), without the 0 ("1012345678") or with
// spaces / dashes. To link a student to a parent by phone whatever the format, every format of the WHOLE number is
// compared (not just its ending, so an Egyptian and a Saudi number that end the same don't match).
import { eq, sql, SQL } from "drizzle-orm";
import { AnyMySqlColumn } from "drizzle-orm/mysql-core";

// country codes (longest first, so "212" wins over "20"/"21")
const DIALS = ["966", "971", "965", "974", "973", "968", "962", "961", "964", "963", "970", "967", "212", "213", "216", "218", "249",
    "20", "90", "91", "92", "44", "49", "33", "39", "34", "1"].sort((a, b) => b.length - a.length);

const intlForms = (dial: string, nat: string) => [`+${dial}${nat}`, `${dial}${nat}`, `00${dial}${nat}`];

/** Every way the same phone number can be saved (digits, maybe a leading +). Empty if it isn't a phone. */
export const phoneForms = (phone: string | null | undefined): string[] => {
    const raw = String(phone ?? "").trim();
    let d = raw.replace(/\D/g, "");
    if (d.length < 7) return [];
    const forms = new Set<string>();
    const isEgyptLocal = (n: string) => n.length === 10 && n.startsWith("1"); // 10xxxxxxxx, 11…, 12…, 15…

    const plus = raw.startsWith("+") || d.startsWith("00");
    if (d.startsWith("00")) d = d.slice(2);
    if (plus || (!d.startsWith("0") && !isEgyptLocal(d) && DIALS.some(c => d.startsWith(c)))) {
        // with the country code
        const dial = DIALS.find(c => d.startsWith(c));
        if (!dial) return [raw.startsWith("+") ? `+${d}` : d];
        const nat = d.slice(dial.length).replace(/^0+/, "");
        intlForms(dial, nat).forEach(f => forms.add(f));
        forms.add(`0${nat}`);           // saved locally
        forms.add(nat);
        return [...forms];
    }
    // local: 0 + national number (or an old Egyptian one without the 0)
    const nat = d.replace(/^0+/, "");
    forms.add(`0${nat}`);
    forms.add(nat);
    if (isEgyptLocal(nat)) intlForms("20", nat).forEach(f => forms.add(f));
    else DIALS.forEach(c => intlForms(c, nat).forEach(f => forms.add(f))); // not an Egyptian mobile: any country
    return [...forms];
};

/** WHERE condition: `column` holds the same phone number as `phone`, in any format (spaces and dashes ignored). */
export const samePhone = (column: AnyMySqlColumn, phone: string): SQL => {
    const forms = phoneForms(phone);
    if (!forms.length) return eq(column, phone);
    return sql`REGEXP_REPLACE(${column}, '[^0-9+]', '') IN (${sql.join(forms.map(f => sql`${f}`), sql`, `)})`;
};

/** True when two saved phones are the same number in any format ("01012345678" and "+201012345678"). */
export const isSamePhone = (a: string | null | undefined, b: string | null | undefined): boolean => {
    const fa = phoneForms(a), fb = new Set(phoneForms(b));
    if (!fa.length || !fb.size) return String(a ?? "").trim() === String(b ?? "").trim();
    return fa.some(f => fb.has(f));
};
