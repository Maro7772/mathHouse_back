// Local (Egypt) or global (abroad) pricing for a student request.
// The student site sends the device's country (from its time zone) and the currency it shows prices in:
//   X-Country: "EG" | "US" | … | "XX" (unknown)      X-Currency: "USD" | "EUR" | …
// Egypt → the EGP price (totalPriceEgp). Abroad → the USD price (totalPriceUsd), shown and recorded in the
// student's currency, paid by bank transfer only (payment methods with available_abroad).
// A request with no X-Country header (an old cached student site) is treated as Egypt, as before.
import { Request } from "express";
import { db } from "../models/connection";
import { Currency } from "../models/schema/admin/currency";

export type Region = { abroad: boolean; country: string | null; currency: string };

export function studentRegion(req: Request): Region {
    const raw = req.get("x-country");
    if (raw === undefined) return { abroad: false, country: null, currency: "EGP" };
    const country = String(raw).trim().toUpperCase().slice(0, 2) || "XX";
    const abroad = country !== "EG";
    let currency = String(req.get("x-currency") || "").trim().toUpperCase().slice(0, 3);
    if (!abroad) currency = "EGP";
    else if (!/^[A-Z]{3}$/.test(currency) || currency === "EGP") currency = "USD"; // never EGP abroad
    return { abroad, country, currency };
}

/** Rates as "units of the currency per 1 base currency" (Settings → Currencies). */
export async function currencyRates(): Promise<Map<string, number>> {
    const rows = await db.select({ code: Currency.code, rate: Currency.exchangeRate }).from(Currency);
    return new Map(rows.map((r) => [String(r.code).toUpperCase(), Number(r.rate)]));
}

/** amount in `from` → `to` with admin's rates; null when a rate is missing. */
export function convertAmount(amount: number, from: string, to: string, rates: Map<string, number>): number | null {
    if (from === to) return amount;
    const f = rates.get(from), t = rates.get(to);
    if (!f || !t) return null;
    return (amount / f) * t;
}

/**
 * What an abroad payment records: the amount the student sends and its EGP equivalent for `payment.amount`
 * (reports and finance stay in EGP). The amount is in the bank account's currency when the payment method
 * has one (e.g. a USD account: "send $20"), else in the student's own currency (as shown to them).
 * Falls back to USD when that currency has no rate.
 */
export async function abroadAmounts(totalUsd: number, region: Region, accountCurrency?: string | null) {
    const rates = await currencyRates();
    const acc = String(accountCurrency || "").toUpperCase();
    let currency = acc && acc !== "EGP" ? acc : region.currency;
    let shown = convertAmount(totalUsd, "USD", currency, rates);
    if (shown == null) { currency = "USD"; shown = totalUsd; }
    const egp = convertAmount(totalUsd, "USD", "EGP", rates);
    if (egp == null) throw new Error("The EGP exchange rate is missing — set it in Settings → Currencies");
    return { currency, currencyAmount: Math.round(shown * 100) / 100, egpAmount: Math.round(egp) };
}
