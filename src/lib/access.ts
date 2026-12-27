import { db } from "@/db";
import { blocks, users } from "@/db/schema";
import { and, eq, or } from "drizzle-orm";

/** Vrai si l'un des deux a bloqué l'autre */
export async function isBlockedBetween(a: number, b: number) {
  const [row] = await db
    .select({ id: blocks.id })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blockerUserId, a), eq(blocks.blockedUserId, b)),
        and(eq(blocks.blockerUserId, b), eq(blocks.blockedUserId, a))
      )
    )
    .limit(1);
  return !!row;
}

/** Tous les comptes à masquer pour cet utilisateur (bloqués dans un sens ou l'autre) */
export async function getBlockedIds(userId: number) {
  const rows = await db
    .select({ a: blocks.blockerUserId, b: blocks.blockedUserId })
    .from(blocks)
    .where(or(eq(blocks.blockerUserId, userId), eq(blocks.blockedUserId, userId)));
  return rows.map((r) => (r.a === userId ? r.b : r.a));
}

/** Statut réel de l'abonnement (date d'expiration comprise) */
export async function getPlan(userId: number) {
  const [u] = await db
    .select({
      isPremium: users.isPremium,
      premiumPlan: users.premiumPlan,
      premiumExpiresAt: users.premiumExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const isPremium = !!u?.isPremium && (!u.premiumExpiresAt || u.premiumExpiresAt > new Date());
  return { isPremium, isGold: isPremium && u?.premiumPlan === "gold" };
}
