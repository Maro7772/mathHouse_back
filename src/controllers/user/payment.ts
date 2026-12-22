import { studentRegion, abroadAmounts } from "../../utils/region";
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { BadRequest, NotFound, UnauthorizedError } from '../../Errors';
import { SuccessResponse } from '../../utils/response';
import { db } from '../../models/connection';
import { packages, paymentMethod, Student, parents, payment } from "../../models/schema";
import { and, count, desc, eq, like, or, sql, isNotNull } from 'drizzle-orm';
import { validateAndSaveLogo } from "../../utils/handleImages";
import { createPaymobCheckoutSession } from "../../utils/paymob";
import { validatePromoCode } from "../../utils/promoCodeValidation";
import { promoCodesUsers } from "../../models/schema";
import { WALLET_METHOD_ID, ensureWalletMethod, takeFromWallet } from "../../utils/walletPay";

import { samePhone } from "../../utils/phone";
import { parseBankDetails } from "../../utils/bankDetails";
const getAuthenticatedStudentId = (req: Request) => {
    const studentId = req.user?.id;
    if (!studentId) throw new UnauthorizedError('Student not logged in');
    return studentId;
};

const getStudentForPackagePayment = async (studentId: string) => {
    const [student] = await db.select({
        id: Student.id,
        firstname: Student.firstname,
        lastname: Student.lastname,
        email: Student.email,
        phone: Student.phone,
        parentphone: Student.parentphone,
    }).from(Student).where(eq(Student.id, studentId)).limit(1);

    if (!student) throw new NotFound("Student not found");
    return student;
};

const getLinkedParentId = async (parentPhone: string | null) => {
    if (!parentPhone) return null;
    const [parent] = await db.select({ id: parents.id }).from(parents).where(samePhone(parents.phoneNumber, parentPhone)).limit(1);
    return parent?.id ?? null;
};

export const creditPackageBalance = async (studentId: string, packageId: string, database: Pick<typeof db, 'select' | 'update'> = db) => {
    const [existingPackage] = await database.select({
        type: packages.type,
        number: packages.number,
    }).from(packages).where(eq(packages.id, packageId)).limit(1);

    if (!existingPackage) throw new NotFound("Package not found");
    if (existingPackage.number <= 0) {
        throw new BadRequest("Package must include at least one number to be added to student's account");
    }

    switch (existingPackage.type) {
        case "live":
            await database.update(Student)
                .set({ livebalance: sql`${Student.livebalance} + ${existingPackage.number}` })
                .where(eq(Student.id, studentId));
            break;
        case "exam":
            await database.update(Student)
                .set({ exambalance: sql`${Student.exambalance} + ${existingPackage.number}` })
                .where(eq(Student.id, studentId));
            break;
        case "question":
            await database.update(Student)
                .set({ questionbalance: sql`${Student.questionbalance} + ${existingPackage.number}` })
                .where(eq(Student.id, studentId));
            break;
        default:
            throw new BadRequest("Invalid package type");
    }
};

export const requestPackageBuy = async (req: Request, res: Response) => {
    const { packageId, paymentMethodId, receiptImg, buyAnswersAddon, includedAnswers, isUpgrade, promoCode } = req.body;
    const studentId = getAuthenticatedStudentId(req);
    const region = studentRegion(req); // Egypt: EGP price; abroad: USD price, bank transfer only

    if (!packageId || !paymentMethodId || !receiptImg) {
        throw new BadRequest("Package ID, Payment Method ID, and receipt image are required");
    }

    const [existingPackage] = await db.select({
        id: packages.id,
        name: packages.name,
        price: packages.price,
        type: packages.type,
        number: packages.number,
        hasAnswers: packages.hasAnswers,
        answersPrice: packages.answersPrice,
        priceUsd: packages.priceUsd,
        answersPriceUsd: packages.answersPriceUsd,
        duration: packages.duration,
    }).from(packages).where(eq(packages.id, packageId)).limit(1);

    if (!existingPackage) throw new NotFound("Package not found");

    // Guard: prevent re-purchasing if there's already a pending or active completed payment
    const [existingPaymentRecord] = await db
        .select({
            id: payment.id,
            status: payment.status,
            createdAt: payment.createdAt,
        })
        .from(payment)
        .where(
            and(
                eq(payment.studentId, studentId),
                eq(payment.packageId, packageId),
                eq(payment.purpose, 'purchase'),
                eq(payment.isDeleted, false),
            )
        )
        .orderBy(desc(payment.createdAt))
        .limit(1);

    if (existingPaymentRecord) {
        if (existingPaymentRecord.status === 'pending') {
            throw new BadRequest('You already have a pending purchase request for this package. Please wait for it to be reviewed before trying again.');
        }
        if (existingPaymentRecord.status === 'completed' && existingPaymentRecord.createdAt) {
            const packageDurationDays = existingPackage.duration ?? 0;
            let isExpired = false;
            if (packageDurationDays > 0) {
                const expiresAt = new Date(existingPaymentRecord.createdAt);
                expiresAt.setDate(expiresAt.getDate() + packageDurationDays);
                if (new Date() >= expiresAt) {
                    isExpired = true;
                }
            }

            if (!isExpired) {
                const [studentBalances] = await db.select({
                    livebalance: Student.livebalance,
                    exambalance: Student.exambalance,
                    questionbalance: Student.questionbalance,
                }).from(Student).where(eq(Student.id, studentId)).limit(1);

                let balance = 0;
                if (existingPackage.type === 'live') balance = studentBalances?.livebalance ?? 0;
                else if (existingPackage.type === 'exam') balance = studentBalances?.exambalance ?? 0;
                else if (existingPackage.type === 'question') balance = studentBalances?.questionbalance ?? 0;

                if (balance > 0) {
                    if (packageDurationDays > 0) {
                        throw new BadRequest('You already have an active subscription for this package. You can repurchase after it expires or remaining items end.');
                    } else {
                        throw new BadRequest('You already have a completed purchase for this package with remaining items.');
                    }
                }
            }
        }
    }

    const [existingPaymentMethod] = await db.select({
        id: paymentMethod.id,
        name: paymentMethod.name,
        isActive: paymentMethod.isActive,
        type: paymentMethod.type,
        availableAbroad: paymentMethod.availableAbroad,
        accountCurrency: paymentMethod.accountCurrency,
    }).from(paymentMethod).where(eq(paymentMethod.id, paymentMethodId)).limit(1);

    if (!existingPaymentMethod) throw new NotFound("Payment method not found");
    if (!existingPaymentMethod.isActive) throw new BadRequest("Payment method is not active");
    if (existingPaymentMethod.type !== "Manual") {
        throw new BadRequest("Use the automatic recharge endpoint for automatic payment methods");
    }
    if (region.abroad && !existingPaymentMethod.availableAbroad) throw new BadRequest("Outside Egypt, please pay by bank transfer");

    const [existingStudent] = await db.select({
        id: Student.id,
        firstname: Student.firstname,
        lastname: Student.lastname,
        email: Student.email,
        phone: Student.phone,
        parentphone: Student.parentphone,
    }).from(Student).where(eq(Student.id, studentId)).limit(1);

    if (!existingStudent) throw new NotFound("Student not found");
    if (!existingStudent.parentphone) throw new BadRequest("Student does not have a parent phone number");

    const [existingParent] = await db.select({ id: parents.id }).from(parents).where(samePhone(parents.phoneNumber, existingStudent.parentphone)).limit(1);
    if (!existingParent) throw new NotFound("Parent not found");

    // the package price for where the student is (abroad: the global USD price)
    const basePrice = Number(region.abroad ? existingPackage.priceUsd : existingPackage.price) || 0;
    const addonPrice = Number(region.abroad ? existingPackage.answersPriceUsd : existingPackage.answersPrice) || 0;
    if (region.abroad && basePrice <= 0 && Number(existingPackage.price) > 0) throw new BadRequest("This package has no price for your country yet");
    let finalAmount = basePrice;
    let answersIncluded = false;
    // the site sends includedAnswers (the wallet route buyAnswersAddon); an upgrade request is left as it was
    const wantsAddon = buyAnswersAddon === true || (includedAnswers === true && !isUpgrade);

    if (existingPackage.type === "exam") {
        if (existingPackage.hasAnswers) {
            answersIncluded = true;
        } else if (wantsAddon) {
            answersIncluded = true;
            finalAmount += addonPrice;
        }
    }

    let appliedPromoCodeId: string | undefined;
    if (promoCode) {
        const promo = await validatePromoCode(promoCode, studentId, { packageId });
        appliedPromoCodeId = promo.id;
        const discountVal = finalAmount * (promo.discountAmount / 100);
        finalAmount = region.abroad
            ? Math.round(Math.max(0, finalAmount - discountVal) * 100) / 100
            : Math.round(Math.max(0, finalAmount - discountVal));
    }
    const recorded = region.abroad
        ? await abroadAmounts(finalAmount, region, existingPaymentMethod.accountCurrency)
        : { currency: "EGP", currencyAmount: finalAmount, egpAmount: finalAmount };

    const savedReceiptImg = await validateAndSaveLogo(req, receiptImg, 'payment_receipts');

    await db.insert(payment).values({
        studentId: studentId,
        parentId: existingParent.id,
        purpose: "purchase",
        paymentMethodId: paymentMethodId,
        amount: recorded.egpAmount,
        currency: recorded.currency,
        currencyAmount: String(recorded.currencyAmount),
        receiptImg: savedReceiptImg,
        source: (req as any).parent ? "parent" : "student", // sent from the parent portal
        packageId: packageId,
        promoCodeId: appliedPromoCodeId,
        includedAnswers: answersIncluded,
        isDeleted: false
    });

    return SuccessResponse(res, { message: 'Package buy request created successfully' }, 201);
};

/** Same "already bought" rule as the other package checkouts: no second order while one is pending or still in use. */
async function assertCanBuyPackage(studentId: string, pkg: { id: string; type: string; duration: number | null }) {
    const [last] = await db.select({ status: payment.status, createdAt: payment.createdAt }).from(payment)
        .where(and(eq(payment.studentId, studentId), eq(payment.packageId, pkg.id), eq(payment.purpose, "purchase"), eq(payment.isDeleted, false)))
        .orderBy(desc(payment.createdAt)).limit(1);
    if (!last) return;
    if (last.status === "pending") throw new BadRequest("You already have a pending purchase request for this package. Please wait for it to be reviewed before trying again.");
    if (last.status !== "completed" || !last.createdAt) return;
    const days = pkg.duration ?? 0;
    if (days > 0) {
        const ends = new Date(last.createdAt);
        ends.setDate(ends.getDate() + days);
        if (new Date() >= ends) return;
    }
    const [b] = await db.select({ live: Student.livebalance, exam: Student.exambalance, question: Student.questionbalance }).from(Student).where(eq(Student.id, studentId)).limit(1);
    const left = pkg.type === "live" ? b?.live : pkg.type === "exam" ? b?.exam : pkg.type === "question" ? b?.question : 0;
    if (Number(left) > 0) {
        throw new BadRequest(days > 0
            ? "You already have an active subscription for this package. You can repurchase after it expires or remaining items end."
            : "You already have a completed purchase for this package with remaining items.");
    }
}

// POST /api/user/payment/package-buy/wallet { packageId, buyAnswersAddon?|includedAnswers?, promoCode? }
// Paid from the wallet: the money leaves the wallet now and the package is added to the student's balance at once.
export const buyPackageWithWallet = async (req: Request, res: Response) => {
    const studentId = getAuthenticatedStudentId(req);
    const { packageId, promoCode } = req.body;
    if (studentRegion(req).abroad) throw new BadRequest("Outside Egypt, please pay by bank transfer");
    const wantsAnswers = req.body.buyAnswersAddon === true || req.body.includedAnswers === true;
    if (!packageId) throw new BadRequest("Package ID is required");

    const [pkg] = await db.select({
        id: packages.id, name: packages.name, price: packages.price, type: packages.type, number: packages.number,
        hasAnswers: packages.hasAnswers, answersPrice: packages.answersPrice, duration: packages.duration,
    }).from(packages).where(eq(packages.id, packageId)).limit(1);
    if (!pkg) throw new NotFound("Package not found");
    await assertCanBuyPackage(studentId, pkg);

    // same price rules as the transfer checkout
    let amount = Number(pkg.price);
    let answersIncluded = false;
    if (pkg.type === "exam") {
        if (pkg.hasAnswers) answersIncluded = true;
        else if (wantsAnswers) { answersIncluded = true; amount += Number(pkg.answersPrice || 0); }
    }
    let promoCodeId: string | undefined;
    if (promoCode) {
        const promo = await validatePromoCode(promoCode, studentId, { packageId });
        promoCodeId = promo.id;
        amount = Math.round(Math.max(0, amount - amount * (promo.discountAmount / 100)));
    }

    const student = await getStudentForPackagePayment(studentId);
    const parentId = await getLinkedParentId(student.parentphone);
    let balance = 0;
    await db.transaction(async (tx) => {
        await ensureWalletMethod(tx);
        const paymentId = randomUUID();
        await tx.insert(payment).values({
            id: paymentId, studentId, parentId, purpose: "purchase", paymentMethodId: WALLET_METHOD_ID,
            amount, status: "completed", source: "student", packageId, promoCodeId, includedAnswers: answersIncluded, isDeleted: false,
        });
        balance = await takeFromWallet(tx, studentId, amount, paymentId);
        if (promoCodeId) await tx.insert(promoCodesUsers).values({ promoCodeId, userId: studentId });
        await creditPackageBalance(studentId, packageId, tx);
    });
    return SuccessResponse(res, { message: `${pkg.name} was paid from your wallet and added to your account`, amount, walletBalance: balance }, 201);
};

export const initiateAutomaticPackageBuy = async (req: Request, res: Response) => {
    const { packageId, paymentMethodId, buyAnswersAddon, promoCode } = req.body;
    if (studentRegion(req).abroad) throw new BadRequest("Outside Egypt, please pay by bank transfer");
    const studentId = getAuthenticatedStudentId(req);

    if (!packageId || !paymentMethodId) {
        throw new BadRequest('Package ID and payment method ID are required');
    }

    const [existingPackage] = await db.select({
        id: packages.id,
        name: packages.name,
        price: packages.price,
        type: packages.type,
        hasAnswers: packages.hasAnswers,
        answersPrice: packages.answersPrice,
        duration: packages.duration,
    }).from(packages).where(eq(packages.id, packageId)).limit(1);

    if (!existingPackage) throw new NotFound('Package not found');

    // Guard: prevent re-purchasing if there's already a pending or active completed payment
    const [existingPaymentRecord] = await db
        .select({
            id: payment.id,
            status: payment.status,
            createdAt: payment.createdAt,
        })
        .from(payment)
        .where(
            and(
                eq(payment.studentId, studentId),
                eq(payment.packageId, packageId),
                eq(payment.purpose, 'purchase'),
                eq(payment.isDeleted, false),
            )
        )
        .orderBy(desc(payment.createdAt))
        .limit(1);

    if (existingPaymentRecord) {
        if (existingPaymentRecord.status === 'pending') {
            throw new BadRequest('You already have a pending purchase request for this package. Please wait for it to be reviewed before trying again.');
        }
        if (existingPaymentRecord.status === 'completed' && existingPaymentRecord.createdAt) {
            const packageDurationDays = existingPackage.duration ?? 0;
            let isExpired = false;
            if (packageDurationDays > 0) {
                const expiresAt = new Date(existingPaymentRecord.createdAt);
                expiresAt.setDate(expiresAt.getDate() + packageDurationDays);
                if (new Date() >= expiresAt) {
                    isExpired = true;
                }
            }

            if (!isExpired) {
                const [studentBalances] = await db.select({
                    livebalance: Student.livebalance,
                    exambalance: Student.exambalance,
                    questionbalance: Student.questionbalance,
                }).from(Student).where(eq(Student.id, studentId)).limit(1);

                let balance = 0;
                if (existingPackage.type === 'live') balance = studentBalances?.livebalance ?? 0;
                else if (existingPackage.type === 'exam') balance = studentBalances?.exambalance ?? 0;
                else if (existingPackage.type === 'question') balance = studentBalances?.questionbalance ?? 0;

                if (balance > 0) {
                    if (packageDurationDays > 0) {
                        throw new BadRequest('You already have an active subscription for this package. You can repurchase after it expires or remaining items end.');
                    } else {
                        throw new BadRequest('You already have a completed purchase for this package with remaining items.');
                    }
                }
            }
        }
    }

    let finalAmount = Number(existingPackage.price);
    let answersIncluded = false;

    if (existingPackage.type === "exam") {
        if (existingPackage.hasAnswers) {
            answersIncluded = true;
        } else if (buyAnswersAddon === true) {
            answersIncluded = true;
            finalAmount += Number(existingPackage.answersPrice || 0);
        }
    }

    let appliedPromoCodeId: string | undefined;
    if (promoCode) {
        const promo = await validatePromoCode(promoCode, studentId, { packageId });
        appliedPromoCodeId = promo.id;
        const discountVal = finalAmount * (promo.discountAmount / 100);
        finalAmount = Math.round(Math.max(0, finalAmount - discountVal));
    }

    if (!Number.isFinite(finalAmount) || finalAmount < 0) {
        throw new BadRequest('Package price calculated is invalid');
    }

    const [existingPaymentMethod] = await db.select({
        id: paymentMethod.id,
        name: paymentMethod.name,
        isActive: paymentMethod.isActive,
        type: paymentMethod.type,
    }).from(paymentMethod).where(eq(paymentMethod.id, paymentMethodId)).limit(1);

    if (!existingPaymentMethod) throw new NotFound('Payment method not found');
    if (!existingPaymentMethod.isActive) throw new BadRequest('Payment method is not active');
    if (existingPaymentMethod.type !== 'Automatic') throw new BadRequest('Selected payment method is not an automatic payment method');
    if (existingPaymentMethod.name.toLowerCase() !== 'paymob') throw new BadRequest('Automatic payments are currently available only through Paymob');

    const student = await getStudentForPackagePayment(studentId);
    const parentId = await getLinkedParentId(student.parentphone);
    const paymentId = randomUUID();

    await db.insert(payment).values({
        id: paymentId,
        amount: finalAmount,
        paymentMethodId,
        studentId,
        parentId,
        source: 'student',
        purpose: 'purchase',
        packageId,
        promoCodeId: appliedPromoCodeId,
        includedAnswers: answersIncluded,
        isDeleted: false
    });

    try {
        const checkoutSession = await createPaymobCheckoutSession({
            amountCents: Math.round(finalAmount * 100),
            merchantOrderId: paymentId,
            student,
        });

        return SuccessResponse(res, {
            message: 'Automatic package payment session created successfully',
            paymentId,
            packageId,
            paymentMethod: existingPaymentMethod.name,
            checkoutUrl: checkoutSession.checkoutUrl,
            iframeUrl: checkoutSession.iframeUrl,
            paymobOrderId: checkoutSession.paymobOrderId,
            callbackUrl: checkoutSession.callbackUrl,
        }, 201);
    } catch (error: any) {
        await db.delete(payment).where(eq(payment.id, paymentId));
        throw new BadRequest(error?.message || 'Failed to initialize automatic package payment');
    }
};

export const getPackageBuyHistory = async (req: Request, res: Response) => {
    const studentId = getAuthenticatedStudentId(req);
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const offset = (page - 1) * limit;
    const search = (req.query.search as string | undefined)?.trim();

    const searchCondition = search
        ? or(
            like(payment.status, `%${search}%`),
            like(packages.name, `%${search}%`),
            like(packages.type, `%${search}%`),
            like(paymentMethod.name, `%${search}%`),
            like(paymentMethod.type, `%${search}%`),
            sql`cast(${payment.amount} as char) like ${`%${search}%`}`
        )
        : undefined;

    const whereCondition = and(
        eq(payment.studentId, studentId),
        eq(payment.purpose, 'purchase'),
        eq(payment.isDeleted, false),
        isNotNull(payment.packageId),
        searchCondition,
    );

    const [totalPackageBuyHistory] = await db
        .select({ count: count() })
        .from(payment)
        .leftJoin(packages, eq(payment.packageId, packages.id))
        .leftJoin(paymentMethod, eq(payment.paymentMethodId, paymentMethod.id))
        .where(whereCondition);

    const total = totalPackageBuyHistory.count;
    const totalPages = Math.ceil(total / limit);

    const packageBuyHistory = await db
        .select({
            id: payment.id,
            amount: payment.amount,
            currency: payment.currency,              // what the student paid in (abroad: their currency)
            currencyAmount: payment.currencyAmount,
            status: payment.status,
            includedAnswers: payment.includedAnswers,
            createdAt: payment.createdAt,
            receiptImg: payment.receiptImg,
            source: payment.source,
            reason: payment.reason,
            package: {
                id: packages.id,
                name: packages.name,
                type: packages.type,
                number: packages.number,
                price: packages.price,
                duration:packages.duration,
                hasAnswers:packages.hasAnswers,
                answersPrice:packages.answersPrice,

            },
            paymentMethod: {
                id: paymentMethod.id,
                name: paymentMethod.name,
                type: paymentMethod.type,
            },
        })
        .from(payment)
        .leftJoin(packages, eq(payment.packageId, packages.id))
        .leftJoin(paymentMethod, eq(payment.paymentMethodId, paymentMethod.id))
        .where(whereCondition)
        .orderBy(desc(payment.createdAt))
        .limit(limit)
        .offset(offset);

    return SuccessResponse(res, {
        message: 'Package buy history retrieved successfully',
        history: packageBuyHistory,
        pagination: { total, page, limit, totalPages },
    });
};

export const selectPaymentMethods = async (req: Request, res: Response) => {
    // outside Egypt only the methods marked "Show to students abroad" (bank transfer), and never card/Paymob
    const abroad = studentRegion(req).abroad;
    const paymentMethods = await db.select({
        id: paymentMethod.id,
        name: paymentMethod.name,
        type: paymentMethod.type,
        logo: paymentMethod.logo,
        isActive: paymentMethod.isActive,
        bankDetails: paymentMethod.bankDetails,         // bank transfer: the account to send to
        accountCurrency: paymentMethod.accountCurrency, // …and the currency to send in
    }).from(paymentMethod).where(and(
        eq(paymentMethod.isActive, true),
        sql`${paymentMethod.id} <> ${WALLET_METHOD_ID}`,
        abroad ? and(eq(paymentMethod.availableAbroad, true), eq(paymentMethod.type, "Manual")) : undefined,
    ));

    return SuccessResponse(res, {
        message: 'Active payment methods retrieved successfully',
        paymentMethods: paymentMethods.map((m) => ({ ...m, bankDetails: parseBankDetails(m.bankDetails) })),
    });
};