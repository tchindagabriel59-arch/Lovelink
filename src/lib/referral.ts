import { db } from "@/db";
import { users, referrals } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";

/**
 * 🎁 Génère un code de parrainage unique
 * Format : PRÉNOM + 4 chiffres aléatoires
 * Ex: "GABRIEL1234", "MARIE5678"
 */
export async function generateUniqueReferralCode(firstName: string): Promise<string> {
  // Nettoyer le prénom : enlever accents, espaces, caractères spéciaux
  const cleanName = firstName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // Enlever les accents
    .replace(/[^a-zA-Z]/g, "") // Garder seulement les lettres
    .toUpperCase()
    .substring(0, 8); // Max 8 caractères pour laisser de la place aux chiffres

  const baseName = cleanName || "USER"; // Fallback si prénom vide

  // Essayer jusqu'à 10 fois de trouver un code unique
  for (let attempt = 0; attempt < 10; attempt++) {
    const randomDigits = Math.floor(1000 + Math.random() * 9000); // 4 chiffres
    const code = `${baseName}${randomDigits}`;

    // Vérifier si le code existe déjà
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.referralCode, code))
      .limit(1);

    if (existing.length === 0) {
      return code; // Code unique trouvé !
    }
  }

  // Fallback : timestamp si vraiment tous les codes sont pris
  return `${baseName}${Date.now().toString().slice(-6)}`;
}

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
export const MAX_REWARDS_PER_MONTH = 4;

/** Ajoute 7 jours de Premium, sans offrir un ancien plan Gold expiré */
async function addSevenDays(userId: number) {
  const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!u) return false;
  const now = new Date();
  const active = u.isPremium && !!u.premiumExpiresAt && u.premiumExpiresAt > now;
  // Premium sans date de fin : ne pas le transformer en Premium de 7 jours
  if (u.isPremium && !u.premiumExpiresAt) return true;
  const base = active ? u.premiumExpiresAt! : now;
  await db
    .update(users)
    .set({
      isPremium: true,
      premiumExpiresAt: new Date(base.getTime() + SEVEN_DAYS),
      premiumPlan: active ? u.premiumPlan || "premium" : "premium",
      updatedAt: now,
    })
    .where(eq(users.id, userId));
  return true;
}

/**
 * 🎁 À l'inscription : 7 jours au filleul. Le parrain attend la vérification.
 */
export async function applyReferralReward(
  referrerId: number,
  referredUserId: number
): Promise<{ success: boolean; error?: string }> {
  try {
    if (referrerId === referredUserId) {
      return { success: false, error: "Auto-parrainage impossible" };
    }

    // referredUserId est unique : un second appel n'insère rien
    const inserted = await db
      .insert(referrals)
      .values({ referrerId, referredUserId, rewardApplied: false, rewardType: "premium_7d" })
      .onConflictDoNothing()
      .returning({ id: referrals.id });

    if (inserted.length === 0) {
      return { success: false, error: "Parrainage déjà appliqué" };
    }

    await addSevenDays(referredUserId);
    return { success: true };
  } catch (error) {
    console.error("Erreur applyReferralReward:", error);
    return { success: false, error: "Erreur parrainage" };
  }
}

/**
 * ✅ À la validation du badge du filleul : 7 jours au parrain,
 * dans la limite de 4 récompenses par mois. Renvoie l'id du parrain récompensé.
 */
export async function rewardReferrer(referredUserId: number): Promise<number | null> {
  const [referral] = await db
    .select()
    .from(referrals)
    .where(eq(referrals.referredUserId, referredUserId))
    .limit(1);
  if (!referral || referral.rewardApplied) return null;

  // Le mois de la récompense est gardé dans rewardType (pas de migration)
  const monthTag = `premium_7d:${new Date().toISOString().slice(0, 7)}`;
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(referrals)
    .where(and(eq(referrals.referrerId, referral.referrerId), eq(referrals.rewardType, monthTag)));
  if (Number(count) >= MAX_REWARDS_PER_MONTH) return null;

  // Réservation atomique : jamais deux récompenses pour le même filleul
  const claimed = await db
    .update(referrals)
    .set({ rewardApplied: true, rewardType: monthTag })
    .where(and(eq(referrals.id, referral.id), eq(referrals.rewardApplied, false)))
    .returning({ id: referrals.id });
  if (claimed.length === 0) return null;

  await addSevenDays(referral.referrerId);
  await db
    .update(users)
    .set({ referralCount: sql`${users.referralCount} + 1` })
    .where(eq(users.id, referral.referrerId));

  return referral.referrerId;
}

/**
 * 🔍 Trouve un user par son code de parrainage
 */
export async function findUserByReferralCode(code: string) {
  if (!code || code.trim() === "") return null;

  const cleanCode = code.trim().toUpperCase();

  const result = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      referralCode: users.referralCode,
    })
    .from(users)
    .where(eq(users.referralCode, cleanCode))
    .limit(1);

  return result[0] || null;
}

/**
 * 📊 Récupère les stats de parrainage d'un user
 */
export async function getReferralStats(userId: number) {
  // Récupérer le user avec son code
  const user = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      referralCode: users.referralCode,
      referralCount: users.referralCount,
      premiumExpiresAt: users.premiumExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (user.length === 0) return null;

  // Récupérer la liste des filleuls
  const filleuls = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      photoUrl: users.photoUrl,
      createdAt: users.createdAt,
      rewarded: referrals.rewardApplied,
    })
    .from(referrals)
    .innerJoin(users, eq(users.id, referrals.referredUserId))
    .where(eq(referrals.referrerId, userId));

  // Calculer les jours de Premium gagnés
  const premiumDaysEarned = (user[0].referralCount || 0) * 7;

  return {
    referralCode: user[0].referralCode,
    referralCount: user[0].referralCount || 0,
    premiumDaysEarned,
    premiumExpiresAt: user[0].premiumExpiresAt,
    filleuls,
  };
}
