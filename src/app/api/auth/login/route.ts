import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq, or, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { createHash } from "crypto";
import { countEvents, recordEvent } from "@/lib/rate-limit";
import { createToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    // Test connexion BDD tout de suite
    try {
      await db.execute(sql`select 1`);
    } catch (dbErr) {
      console.error("DB CONNECT ERROR:", dbErr);
      return NextResponse.json({ error: "Service temporairement indisponible" }, { status: 503 });
    }

    const body = await req.json();
    const inputIdentifier = String(
      body.email || body.phone || body.identifier || ""
    ).trim();
    const password = String(body.password || "");

    if (!inputIdentifier || !password) {
      return NextResponse.json(
        { error: "Identifiant et mot de passe requis" },
        { status: 400 }
      );
    }

    const cleanInput = inputIdentifier.toLowerCase();

    // Anti force brute : 8 échecs par compte ou 40 par adresse IP en 15 minutes.
    // La limite IP est large : les opérateurs mobiles partagent leurs adresses.
    const ipAddress =
      req.headers.get("x-forwarded-for")?.split(",")[0].trim().slice(0, 45) || undefined;
    // 651..., 237651... et +237 651... désignent le même compte
    const accountKey = cleanInput.includes("@")
      ? cleanInput
      : cleanInput.replace(/\D/g, "").replace(/^237/, "");
    const tag = `login_fail:${createHash("sha256").update(accountKey).digest("hex").slice(0, 16)}`;
    const since = new Date(Date.now() - 15 * 60 * 1000);
    const [accountFails, ipFails] = await Promise.all([
      countEvents("/api/auth/login", since, { tag }),
      ipAddress ? countEvents("/api/auth/login", since, { ipAddress }) : 0,
    ]);
    if (accountFails >= 8 || ipFails >= 40) {
      return NextResponse.json(
        { error: "Trop de tentatives. Réessaie dans 15 minutes." },
        { status: 429 }
      );
    }
    const recordFailure = () => recordEvent("/api/auth/login", 401, { tag, ipAddress });
    const cleanDigits = inputIdentifier.replace(/[\s\-\+\(\)]/g, "");
    const cleanNo237 = cleanDigits.replace(/^237/, "");

    const phoneEmailRaw = `phone_${cleanDigits}@phone.lovelink237.com`;
    const phoneEmailNo237 = `phone_${cleanNo237}@phone.lovelink237.com`;
    const phoneEmailWith237 = `phone_237${cleanNo237}@phone.lovelink237.com`;

    let user: any = null;
    try {
      const rows = await db
        .select()
        .from(users)
        .where(
          or(
            eq(users.email, cleanInput),
            eq(users.email, phoneEmailRaw),
            eq(users.email, phoneEmailNo237),
            eq(users.email, phoneEmailWith237)
          )
        )
        .limit(1);
      user = rows[0] || null;
    } catch (findErr) {
      console.error("FIND USER ERROR:", findErr);
      return NextResponse.json({ error: "Service temporairement indisponible" }, { status: 503 });
    }

    if (!user) {
      await recordFailure();
      return NextResponse.json(
        { error: "Identifiant ou mot de passe incorrect" },
        { status: 401 }
      );
    }

    if (!user.passwordHash) {
      return NextResponse.json(
        { error: "Identifiant ou mot de passe incorrect" },
        { status: 401 }
      );
    }

    let passwordMatch = false;
    try {
      passwordMatch = await bcrypt.compare(password, user.passwordHash);
    } catch (bcryptErr) {
      console.error("BCRYPT ERROR:", bcryptErr);
      return NextResponse.json(
        { error: "Service temporairement indisponible" },
        { status: 503 }
      );
    }

    if (!passwordMatch) {
      await recordFailure();
      return NextResponse.json(
        { error: "Identifiant ou mot de passe incorrect" },
        { status: 401 }
      );
    }

    if (user.isBanned) {
      return NextResponse.json(
        { error: "Identifiant ou mot de passe incorrect" },
        { status: 401 }
      );
    }

    try {
      await db
        .update(users)
        .set({ isOnline: true, lastSeen: new Date() })
        .where(eq(users.id, user.id));
    } catch (e) {
      console.error("lastSeen update error:", e);
      // on continue même si ça échoue
    }

    let token = "";
    try {
      token = await createToken(user.id);
    } catch (tokenErr) {
      console.error("TOKEN ERROR:", tokenErr);
      return NextResponse.json(
        { error: "Service temporairement indisponible" },
        { status: 503 }
      );
    }

    const response = NextResponse.json({
      success: true,
      user: {
        id: user.id,
        firstName: user.firstName,
        email: user.email,
      },
    });

    response.cookies.set("auth_token", token, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 365,
      path: "/",
    });

    return response;
  } catch (error) {
    console.error("Login fatal error:", error);
    return NextResponse.json(
      { error: "Service temporairement indisponible" },
      { status: 503 }
    );
  }
}
