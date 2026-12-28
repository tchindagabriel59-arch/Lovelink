import { NextResponse } from "next/server";
import { db } from "@/db";
import { users, passwordResetTokens } from "@/db/schema";
import { eq, and, isNull, gt } from "drizzle-orm";
import crypto from "crypto";
import { countEvents, recordEvent } from "@/lib/rate-limit";
import { sendPasswordResetEmail } from "@/lib/emails";

// Le lien de réinitialisation n'est JAMAIS renvoyé au navigateur : connaître
// l'email et la date de naissance de quelqu'un ne prouve pas qu'on est lui.
export async function POST(request: Request) {
  try {
    const { identifier } = await request.json();
    const input = String(identifier || "").trim().toLowerCase();

    if (!input) {
      return NextResponse.json({ error: "Veuillez remplir le champ." }, { status: 400 });
    }

    // Comptes créés par numéro : pas d'email, on passe par le support
    if (!input.includes("@") || input.endsWith("@phone.lovelink237.com")) {
      return NextResponse.json({ success: true, method: "support" });
    }

    // 10 demandes par heure et par IP, 5 par jour et par adresse email.
    // Même réponse que le compte existe ou non.
    const endpoint = "/api/auth/forgot-password";
    const ipAddress =
      request.headers.get("x-forwarded-for")?.split(",")[0].trim().slice(0, 45) || undefined;
    const tag = `reset:${crypto.createHash("sha256").update(input).digest("hex").slice(0, 16)}`;
    const [byIp, byEmail] = await Promise.all([
      ipAddress
        ? countEvents(endpoint, new Date(Date.now() - 60 * 60 * 1000), { ipAddress })
        : 0,
      countEvents(endpoint, new Date(Date.now() - 24 * 60 * 60 * 1000), { tag }),
    ]);
    if (byIp >= 10 || byEmail >= 5) {
      return NextResponse.json(
        { error: "Trop de demandes. Réessaie plus tard ou contacte le support." },
        { status: 429 }
      );
    }
    await recordEvent(endpoint, 200, { ipAddress, tag });

    const [user] = await db
      .select({ id: users.id, firstName: users.firstName, email: users.email })
      .from(users)
      .where(eq(users.email, input))
      .limit(1);

    if (user) {
      // Un seul email toutes les 2 minutes par compte
      const [recent] = await db
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, user.id),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, new Date(Date.now() + 13 * 60 * 1000))
          )
        )
        .limit(1);

      if (!recent) {
        const token = crypto.randomBytes(32).toString("hex");
        const codeHash = crypto.createHash("sha256").update(token).digest("hex");

        await db
          .update(passwordResetTokens)
          .set({ usedAt: new Date() })
          .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));

        await db.insert(passwordResetTokens).values({
          userId: user.id,
          codeHash,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        });

        await sendPasswordResetEmail(user.email, user.firstName, token);
      }
    }

    // Même réponse que le compte existe ou non
    return NextResponse.json({ success: true, method: "email" });
  } catch (error) {
    console.error("Forgot password error:", error);
    return NextResponse.json({ error: "Une erreur interne est survenue." }, { status: 500 });
  }
}
