// Bank transfer details of a payment method (the account students send money to).
// Stored as JSON text in paymentMethod.bank_details (MariaDB 10.3 has no real JSON type).
// Only these fields are kept; empty ones are dropped. No secrets here: this is what students see.
import { BadRequest } from "../Errors/BadRequest";

export const BANK_FIELDS = ["bankName", "accountName", "accountNumber", "iban", "swift", "bankAddress", "note"] as const;
export type BankDetails = Partial<Record<(typeof BANK_FIELDS)[number], string>>;

/** request body → JSON text to store (null = no details). undefined = not sent (keep what is stored). */
export function cleanBankDetails(input: unknown): string | null | undefined {
    if (input === undefined) return undefined;
    if (input === null || input === "") return null;
    let obj: any = input;
    if (typeof input === "string") {
        try { obj = JSON.parse(input); } catch { throw new BadRequest("Bank details must be an object"); }
    }
    if (typeof obj !== "object" || Array.isArray(obj)) throw new BadRequest("Bank details must be an object");
    const out: BankDetails = {};
    for (const k of BANK_FIELDS) {
        const v = obj[k];
        if (v === undefined || v === null) continue;
        const t = String(v).trim().slice(0, k === "note" ? 1000 : 200);
        if (t) out[k] = t;
    }
    return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** stored JSON text → object (null when empty / broken). */
export function parseBankDetails(text: string | null | undefined): BankDetails | null {
    if (!text) return null;
    try {
        const o = JSON.parse(text);
        return o && typeof o === "object" ? o : null;
    } catch { return null; }
}

/** "usd" → "USD"; "" / null → null; anything else not 3 letters → error. undefined = not sent. */
export function cleanAccountCurrency(input: unknown): string | null | undefined {
    if (input === undefined) return undefined;
    if (input === null || input === "") return null;
    const c = String(input).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new BadRequest("Account currency must be a 3-letter code like USD");
    return c;
}
