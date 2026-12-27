import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { payments, users } from "@/db/schema";
import { and, eq, or } from "drizzle-orm";
import { verifyNotchPaySignature } from "@/lib/notchpay";
import { getSubscriptionExpiryDate, BillingPeriod } from "@/lib/paydunya";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-notch-signature") || "";

    // La signature est obligatoire : aucun webhook ne doit être traité sans elle.
    if (!process.env.NOTCHPAY_HASH_KEY) {
      console.error("[NotchPay webhook] NOTCHPAY_HASH_KEY is not configured.");
      return NextResponse.json({ error: "Configuration paiement indisponible" }, { status: 503 });
    }

    if (!verifyNotchPaySignature(rawBody, signature)) {
      console.error("[NotchPay webhook] Invalid signature.");
      return NextResponse.json({ error: "Signature invalide" }, { status: 401 });
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Payload invalide" }, { status: 400 });
    }

    const { event, data } = payload;
    if (!data || typeof data !== "object") {
      return NextResponse.json({ error: "Données de paiement manquantes" }, { status: 400 });
    }

    // Seul l’événement "payment.complete" nous intéresse
    if (event !== "payment.complete") {
      return NextResponse.json({ message: "Événement ignoré" }, { status: 200 });
    }

    const reference = String(data.reference || "");
    const merchantTxId = String(data.merchant_reference || reference);
    if (!reference || !merchantTxId) {
      return NextResponse.json({ error: "Référence de paiement manquante" }, { status: 400 });
    }

    const providerStatus = String(data.status || "").toLowerCase();
    if (providerStatus !== "complete" && providerStatus !== "completed") {
      return NextResponse.json({ error: "Statut de paiement non confirmé" }, { status: 400 });
    }

    // 2. Recherche du paiement en base de données
    const [payment] = await db
      .select()
      .from(payments)
      .where(
        or(
          eq(payments.merchantTransactionId, merchantTxId),
          eq(payments.paymentToken, reference)
        )
      )
      .limit(1);

    if (!payment) {
      console.error("❌ Paiement non trouvé pour la référence :", merchantTxId);
      return NextResponse.json({ error: "Paiement introuvable" }, { status: 404 });
    }

    if (payment.status === "completed" || payment.status === "success") {
      return NextResponse.json({ message: "Déjà traité" }, { status: 200 });
    }

    if (payment.status !== "pending") {
      return NextResponse.json(
        { message: "Paiement non disponible pour traitement", status: payment.status },
        { status: payment.status === "processing" ? 202 : 409 }
      );
    }

    if (data.merchant_reference && String(data.merchant_reference) !== payment.merchantTransactionId) {
      return NextResponse.json({ error: "Référence marchand incohérente" }, { status: 400 });
    }

    // Le montant et la devise du webhook signé doivent correspondre à la commande locale.
    const paidAmount = Number(data.amount);
    const paidCurrency = String(data.currency || "").toUpperCase();
    if (!Number.isFinite(paidAmount) || paidAmount !== Number(payment.amount)) {
      console.error("[NotchPay webhook] Amount mismatch for payment", payment.id);
      return NextResponse.json({ error: "Montant de paiement incohérent" }, { status: 400 });
    }
    if (!paidCurrency || paidCurrency !== String(payment.currency || "XOF").toUpperCase()) {
      console.error("[NotchPay webhook] Currency mismatch for payment", payment.id);
      return NextResponse.json({ error: "Devise de paiement incohérente" }, { status: 400 });
    }

    // Empêcher deux notifications simultanées d'activer deux fois le même achat.
    const [claimedPayment] = await db
      .update(payments)
      .set({ status: "processing", updatedAt: new Date(), webhookReceivedAt: new Date() })
      .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")))
      .returning({ id: payments.id });

    if (!claimedPayment) {
      return NextResponse.json({ message: "Paiement déjà en cours de traitement" }, { status: 202 });
    }

    // 4. Activer le Boost ou l'Abonnement pour l'utilisateur
    const userId = payment.userId;
    const plan = payment.plan;
    const period = payment.billingPeriod as BillingPeriod;
    const expiresAt = getSubscriptionExpiryDate(period);

    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);

    if (user) {
      const u = user as any; // Cast TypeScript pour éviter les erreurs de type pendant le build Vercel

      if (plan === "boost") {
        // 🔥 Activation du Boost (champ canonique du schéma : boostEndAt)
        const currentBoostExpiry = u.boostEndAt ? new Date(u.boostEndAt) : new Date();
        const baseDate = currentBoostExpiry > new Date() ? currentBoostExpiry : new Date();
        
        // Calcul cumulatif du boost
        let hoursToAdd = 24;
        if (period === "3d") hoursToAdd = 72;
        if (period === "7d") hoursToAdd = 168;

        const newBoostExpiry = new Date(baseDate.getTime() + hoursToAdd * 60 * 60 * 1000);

        await db
          .update(users)
          .set({
            boostEndAt: newBoostExpiry,
            lastBoostAt: new Date(),
            updatedAt: new Date(),
          } as any)
          .where(eq(users.id, userId));
          
        console.log(`🚀 Boost activé pour utilisateur ${userId} jusqu'au ${newBoostExpiry}`);
      } else {
        // 💎 Activation Premium / Gold
        const currentExpiry = u.premiumExpiresAt ? new Date(u.premiumExpiresAt) : null;
        const stackedExpiry = u.isPremium && currentExpiry && currentExpiry > new Date()
          ? new Date(currentExpiry)
          : new Date();
        const finalExpiry = new Date(stackedExpiry);
        if (period === "yearly" || period === "1year" || period === "year") {
          finalExpiry.setFullYear(finalExpiry.getFullYear() + 1);
        } else {
          finalExpiry.setMonth(finalExpiry.getMonth() + 1);
        }

        await db
          .update(users)
          .set({
            isPremium: true,
            premiumPlan: plan,
            premiumExpiresAt: finalExpiry,
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId));

        console.log(`💎 Plan ${plan} activé pour utilisateur ${userId} jusqu'au ${finalExpiry}`);
      }
    }

    await db
      .update(payments)
      .set({ status: "success", completedAt: new Date(), verifiedAt: new Date(), updatedAt: new Date() })
      .where(eq(payments.id, payment.id));

    return NextResponse.json({ success: true, message: "Paiement NotchPay validé avec succès" });
  } catch (error) {
    console.error("❌ Erreur Webhook NotchPay:", error);
    return NextResponse.json({ error: "Erreur interne webhook" }, { status: 500 });
  }
}
