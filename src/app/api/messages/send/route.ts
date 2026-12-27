// src/app/api/messages/send/route.ts
import { NextResponse } from "next/server";
import { db } from "@/db";
import { messages, matches, users } from "@/db/schema";
import { isBlockedBetween, getPlan } from "@/lib/access";
import { containsContact, isMedia } from "@/lib/contact-filter";
import { and, eq, or } from "drizzle-orm";
import { getCurrentUserId } from "@/lib/auth";
import { requirePhoto } from "@/lib/photo-check";
import { createNotification } from "@/lib/notifications";
import { sendPushToUser, PushTemplates } from "@/lib/push";
import { logApiCall } from "@/lib/api-logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const startTime = Date.now();
  const endpoint = "/api/messages/send";
  const method = "POST";
  const userAgent = req.headers.get("user-agent") || undefined;
  const ipAddress =
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    req.headers.get("x-real-ip") ||
    undefined;

  try {
    const userId = await getCurrentUserId();
    if (!userId) {
      logApiCall({ endpoint, method, statusCode: 401, durationMs: Date.now() - startTime, errorMessage: "Non autorisé", userAgent, ipAddress });
      return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
    }

    const photoCheck = await requirePhoto(userId);
    if (photoCheck) {
      logApiCall({ endpoint, method, statusCode: 403, durationMs: Date.now() - startTime, userId, errorMessage: "Pas de photo requise", userAgent, ipAddress });
      return photoCheck;
    }

    const body = await req.json();
    const receiverId = Number(body.receiverId || body.toUserId);
    const content = String(body.content || body.message || "").trim();

    if (!receiverId || isNaN(receiverId)) {
      logApiCall({ endpoint, method, statusCode: 400, durationMs: Date.now() - startTime, userId, errorMessage: "receiverId manquant", userAgent, ipAddress });
      return NextResponse.json({ error: "Destinataire manquant" }, { status: 400 });
    }

    if (!content) {
      logApiCall({ endpoint, method, statusCode: 400, durationMs: Date.now() - startTime, userId, errorMessage: "Message vide", userAgent, ipAddress });
      return NextResponse.json({ error: "Message vide" }, { status: 400 });
    }

    // 1. Vérifier si un match existe déjà
    if (content.length > 5000) {
      return NextResponse.json({ error: "Message trop long (maximum 5 000 caractères)" }, { status: 413 });
    }

    const [target] = await db
      .select({ id: users.id, isBanned: users.isBanned })
      .from(users)
      .where(eq(users.id, receiverId))
      .limit(1);
    if (!target || target.isBanned || receiverId === userId || (await isBlockedBetween(userId, receiverId))) {
      return NextResponse.json({ error: "Destinataire indisponible" }, { status: 403 });
    }
    // Photos et vocaux passent par la conversation, pas par ce raccourci
    if (isMedia(content) || containsContact(content)) {
      return NextResponse.json(
        { error: "Ce contenu ne peut pas être envoyé ici", code: "CONTACT_BLOCKED" },
        { status: 403 }
      );
    }

    const existingMatches = await db
      .select()
      .from(matches)
      .where(
        or(
          and(eq(matches.user1Id, userId), eq(matches.user2Id, receiverId)),
          and(eq(matches.user1Id, receiverId), eq(matches.user2Id, userId))
        )
      )
      .limit(1);

    let matchId: number;

    if (existingMatches && existingMatches.length > 0) {
      matchId = existingMatches[0].id;
    } else {
      // Créer le match s'il n'existe pas encore
      // Écrire sans match est un avantage Premium (vérifié côté serveur)
      if (!(await getPlan(userId)).isPremium) {
        return NextResponse.json(
          { error: "Le message direct est réservé aux membres Premium", code: "PREMIUM_REQUIRED" },
          { status: 403 }
        );
      }
      const newMatches = await db
        .insert(matches)
        .values({
          user1Id: userId,
          user2Id: receiverId,
        })
        .returning();

      if (!newMatches || newMatches.length === 0) {
        throw new Error("Échec de la création du match");
      }
      matchId = newMatches[0].id;
    }

    // 2. Insérer le message (Messagerie 100% ILLIMITÉE)
    const newMessages = await db
      .insert(messages)
      .values({
        matchId,
        senderId: userId,
        content,
        isRead: false,
      })
      .returning();

    // 3. Notifications non-bloquantes
    Promise.all([
      createNotification({
        userId: receiverId,
        type: "message",
        fromUserId: userId,
        content: `💬 Message : ${content.substring(0, 50)}${content.length > 50 ? "..." : ""}`,
      }),
      sendPushToUser(receiverId, PushTemplates.message("Nouveau message", content.substring(0, 60))),
    ]).catch((e) => console.error("Notif non bloquante:", e));

    logApiCall({ endpoint, method, statusCode: 200, durationMs: Date.now() - startTime, userId, errorMessage: `Message envoyé au match ${matchId}`, userAgent, ipAddress });

    return NextResponse.json({ success: true, message: newMessages[0], matchId });
  } catch (error) {
    console.error("Erreur POST /api/messages/send:", error);
    const msg = error instanceof Error ? error.message : String(error);
    logApiCall({ endpoint, method, statusCode: 500, durationMs: Date.now() - startTime, errorMessage: msg, userAgent, ipAddress });
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}
