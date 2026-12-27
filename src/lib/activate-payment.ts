import { db } from "@/db";
import { payments, users, subscriptions, notifications } from "@/db/schema";
import { and, eq, lt, notInArray, or, ne, sql } from "drizzle-orm";
import { sendPushToUser, PushTemplates } from "@/lib/push";
import { sendMetaEvent, generateEventId } from "@/lib/meta-capi";

const BOOST_HOURS: Record<string, number> = { "1h": 1, "24h": 24, "3d": 72, "7d": 168 };

/**
 * Point d'entrée UNIQUE pour activer un paiement confirmé (PayDunya, NotchPay,
 * vérification client, validation admin). Sans risque de double activation :
 * le paiement est d'abord "réservé" par une mise à jour conditionnelle.
 */
export async function activatePayment(paymentId: number, statusMessage: string) {
  const staleBefore = new Date(Date.now() - 2 * 60 * 1000);
  const [payment] = await db
    .update(payments)
    .set({ status: "processing", updatedAt: new Date() })
    .where(
      and(
        eq(payments.id, paymentId),
        or(
          notInArray(payments.status, ["success", "completed", "processing"]),
          and(eq(payments.status, "processing"), lt(payments.updatedAt, staleBefore))
        )
      )
    )
    .returning();

  if (!payment) return { activated: false as const };

  const userId = payment.userId;
  const now = new Date();
  const period = String(payment.billingPeriod || "monthly").toLowerCase();
  let until: Date;
  const eventId = payment.metaEventId || generateEventId();

  try {
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new Error("Utilisateur introuvable");

    if (payment.plan === "boost") {
      const base = user.boostEndAt && user.boostEndAt > now ? user.boostEndAt : now;
      until = new Date(base.getTime() + (BOOST_HOURS[period] ?? 24) * 60 * 60 * 1000);
      await db
        .update(users)
        .set({ boostEndAt: until, lastBoostAt: now, updatedAt: now })
        .where(eq(users.id, userId));
    } else {
      const plan = payment.plan === "gold" ? "gold" : "premium";
      const base =
        user.isPremium && user.premiumExpiresAt && user.premiumExpiresAt > now
          ? user.premiumExpiresAt
          : now;
      until = new Date(base);
      if (period === "yearly") until.setFullYear(until.getFullYear() + 1);
      else until.setMonth(until.getMonth() + 1);

      await db
        .update(users)
        .set({ isPremium: true, premiumPlan: plan, premiumExpiresAt: until, updatedAt: now })
        .where(eq(users.id, userId));
    }

    await db
      .update(payments)
      .set({
        status: "success",
        completedAt: now,
        verifiedAt: now,
        updatedAt: now,
        metaEventId: eventId,
        statusMessage,
      })
      .where(eq(payments.id, paymentId));
  } catch (error) {
    // Libère la réservation pour permettre une nouvelle tentative
    await db
      .update(payments)
      .set({ status: "pending", updatedAt: new Date() })
      .where(and(eq(payments.id, paymentId), ne(payments.status, "success")));
    throw error;
  }

  // Effets secondaires : un échec ici n'annule pas l'activation
  const isBoost = payment.plan === "boost";
  const label = payment.plan === "gold" ? "Gold" : "Premium";
  const dateLabel = until.toLocaleDateString("fr-FR", { timeZone: "Africa/Douala" });

  if (!isBoost) {
    try {
      await db.insert(subscriptions).values({
        userId,
        plan: payment.plan,
        billingPeriod: period === "yearly" ? "yearly" : "monthly",
        amount: payment.amount,
        currency: payment.currency,
        status: "active",
        startsAt: now,
        expiresAt: until,
        autoRenew: false,
      });
    } catch (e) {
      console.error("Subscription insert:", e);
    }
  }

  try {
    await db.insert(notifications).values({
      userId,
      type: isBoost ? "boost_activated" : "premium_activated",
      content: isBoost
        ? "🚀 Ton Boost est activé ! Ton profil est mis en avant."
        : `💎 Ton ${label} est activé jusqu'au ${dateLabel} !`,
    });
    await sendPushToUser(
      userId,
      isBoost
        ? PushTemplates.boost()
        : {
            title: `💎 ${label} activé !`,
            body: `Ton abonnement est actif jusqu'au ${dateLabel}.`,
            icon: "/icon",
            tag: "premium_activated",
            url: "/premium",
          }
    );
  } catch (e) {
    console.error("Notif activation:", e);
  }

  try {
    const [u] = await db
      .select({ email: users.email, firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (u) {
      await sendMetaEvent({
        eventName: "Purchase",
        eventId,
        eventSourceUrl: "https://lovelink237.com/premium/success",
        userData: { email: u.email, firstName: u.firstName, lastName: u.lastName },
        customData: {
          currency: "XOF",
          value: payment.amount,
          content_name: `LoveLink ${payment.plan}`,
          content_ids: [payment.plan],
          content_type: "product",
        },
      });
    }
  } catch (e) {
    console.error("[Meta CAPI] Purchase:", e);
  }

  return { activated: true as const, plan: payment.plan, until, eventId };
}
