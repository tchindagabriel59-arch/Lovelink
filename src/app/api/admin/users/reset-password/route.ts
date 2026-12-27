// src/app/api/admin/users/reset-password/route.ts
import { NextResponse } from "next/server";
import { db } from "@/db";
import { users, passwordResetTokens } from "@/db/schema";
import { eq } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { randomInt } from "crypto";
import { isCurrentUserAdmin } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
    if (!(await isCurrentUserAdmin())) {
      return NextResponse.json({ success: false, error: "Accès refusé" }, { status: 403 });
    }

    const body = await req.json().catch(() => ({} as any));
    const userId = Number(body.userId ?? body.id ?? body.targetUserId);

    if (!userId || Number.isNaN(userId)) {
      return NextResponse.json(
        { success: false, error: "ID utilisateur manquant." },
        { status: 400 }
      );
    }

    // Code lisible : Lk-XXXXXXXX
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let random = "";
    for (let i = 0; i < 8; i++) {
      random += chars.charAt(randomInt(chars.length));
    }
    const temporaryPassword = `Lk-${random}`;
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    // 1) Update mot de passe user
    await db
      .update(users)
      .set({ passwordHash })
      .where(eq(users.id, userId));

    // 2) Stocke aussi le token (pour retrouver le compte par le code)
    try {
      await db.insert(passwordResetTokens).values({
        userId,
        codeHash: passwordHash,
        expiresAt,
      });
    } catch (e) {
      console.warn("[Admin-Reset] password_reset_tokens insert failed:", e);
    }

    // Réponse compatible avec le plus grand nombre de frontends admin
    return NextResponse.json({
      success: true,
      ok: true,
      password: temporaryPassword,
      temporaryPassword,
      newPassword: temporaryPassword,
      message: temporaryPassword,
      data: {
        password: temporaryPassword,
        temporaryPassword,
      },
    });
  } catch (error: any) {
    console.error("[Admin-Reset] FATAL:", error);
    return NextResponse.json(
      { success: false, error: "Erreur serveur" },
      { status: 500 }
    );
  }
}
