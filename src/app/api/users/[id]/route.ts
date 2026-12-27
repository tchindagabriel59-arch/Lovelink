import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { and, eq, isNull, or } from "drizzle-orm";
import { getPlan, isBlockedBetween } from "@/lib/access";
import { getCurrentUserId } from "@/lib/auth";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const currentUserId = await getCurrentUserId();
    if (!currentUserId) {
      return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
    }

    const { id } = await params;
    const targetId = parseInt(id);

    if (isNaN(targetId)) {
      return NextResponse.json({ error: "ID invalide" }, { status: 400 });
    }

    const [targetUser] = await db
      .select({
        id: users.id,
        firstName: users.firstName,
        birthDate: users.birthDate,
        gender: users.gender,
        city: users.city,
        country: users.country,
        bio: users.bio,
        interests: users.interests,
        occupation: users.occupation,
        maritalStatus: users.maritalStatus,
        photoUrl: users.photoUrl,
        photo1Url: users.photo1Url,
        photo2Url: users.photo2Url,
        photo3Url: users.photo3Url,
        photo4Url: users.photo4Url,
        isOnline: users.isOnline,
        lastSeen: users.lastSeen,
        isVerified: users.isVerified,
        isPremium: users.isPremium,
      })
      .from(users)
      .where(and(eq(users.id, targetId), or(eq(users.isBanned, false), isNull(users.isBanned))))
      .limit(1);

    if (!targetUser || (await isBlockedBetween(currentUserId, targetId))) {
      return NextResponse.json({ error: "Utilisateur introuvable" }, { status: 404 });
    }

    // Gratuit : photo principale seulement, les autres ne quittent pas le serveur
    const { photo1Url, photo2Url, photo3Url, photo4Url, ...publicUser } = targetUser;
    const photoCount = [targetUser.photoUrl, photo1Url, photo2Url, photo3Url, photo4Url].filter(Boolean).length;
    const canSeeAll = targetId === currentUserId || (await getPlan(currentUserId)).isPremium;

    return NextResponse.json({
      user: canSeeAll ? { ...targetUser, photoCount } : { ...publicUser, photoCount },
    });
  } catch (error) {
    console.error("Erreur GET user public profile:", error);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}
