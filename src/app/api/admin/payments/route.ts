import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { payments, users } from "@/db/schema";
import { eq, desc, or, sql } from "drizzle-orm";
import { getCurrentUserId } from "@/lib/auth";
import { activatePayment } from "@/lib/activate-payment";

export async function GET(req: NextRequest) {
  try {
    const adminId = await getCurrentUserId();
    if (!adminId) {
      return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
    }

    const [admin] = await db
      .select({ isAdmin: users.isAdmin })
      .from(users)
      .where(eq(users.id, adminId))
      .limit(1);

    if (!admin?.isAdmin) {
      return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
    }

    const tab = (req.nextUrl.searchParams.get("tab") || "pending").toLowerCase();

    const selectShape = {
      payment: payments,
      user: {
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        photoUrl: users.photoUrl,
        email: users.email,
      },
    };

    let items;

    if (tab === "success" || tab === "validated") {
      items = await db
        .select(selectShape)
        .from(payments)
        .leftJoin(users, eq(payments.userId, users.id))
        .where(
          or(
            eq(payments.status, "success"),
            eq(payments.status, "completed")
          )
        )
        .orderBy(desc(payments.completedAt), desc(payments.createdAt))
        .limit(100);
    } else {
      items = await db
        .select(selectShape)
        .from(payments)
        .leftJoin(users, eq(payments.userId, users.id))
        .where(eq(payments.status, "pending"))
        .orderBy(desc(payments.createdAt));
    }

    const [pendingCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(payments)
      .where(eq(payments.status, "pending"));

    const [successCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(payments)
      .where(
        or(
          eq(payments.status, "success"),
          eq(payments.status, "completed")
        )
      );

    const [successSum] = await db
      .select({
        total: sql<number>`coalesce(sum(${payments.amount}), 0)::int`,
      })
      .from(payments)
      .where(
        or(
          eq(payments.status, "success"),
          eq(payments.status, "completed")
        )
      );

    // rétrocompat : "pending" pour l'ancien front
    return NextResponse.json({
      pending: tab === "pending" ? items : [],
      validated: tab === "success" || tab === "validated" ? items : [],
      items,
      counts: {
        pending: pendingCount?.count || 0,
        success: successCount?.count || 0,
        successTotalXof: Number(successSum?.total || 0),
      },
    });
  } catch (error) {
    console.error("Erreur GET pending payments:", error);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}

// ... garde ton POST et DELETE tels quels (avec le fix 1h)

// 2️⃣ POST : Valider un paiement manuel → active Boost ou Premium
export async function POST(req: NextRequest) {
  try {
    const adminId = await getCurrentUserId();
    if (!adminId) {
      return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
    }

    const [admin] = await db
      .select({ isAdmin: users.isAdmin })
      .from(users)
      .where(eq(users.id, adminId))
      .limit(1);

    if (!admin?.isAdmin) {
      return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
    }

    const body = await req.json();
    const paymentId = Number(body.paymentId);

    if (!paymentId || Number.isNaN(paymentId)) {
      return NextResponse.json({ error: "ID de paiement manquant" }, { status: 400 });
    }

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId))
      .limit(1);

    if (!payment) {
      return NextResponse.json({ error: "Paiement introuvable" }, { status: 404 });
    }

    // Déjà validé ?
    if (payment.status === "success" || payment.status === "completed") {
      return NextResponse.json({ success: true, message: "Déjà validé" });
    }

    const result = await activatePayment(payment.id, "Validé manuellement (admin CM)");
    if (!result.activated) {
      return NextResponse.json({ success: true, message: "Déjà validé ou en cours" });
    }

    const isBoost = result.plan === "boost";
    return NextResponse.json({
      success: true,
      type: isBoost ? "boost" : "premium",
      plan: result.plan,
      ...(isBoost
        ? { boostEndAt: result.until.toISOString() }
        : { premiumExpiresAt: result.until.toISOString() }),
      message: `${result.plan} activé jusqu'au ${result.until.toLocaleDateString("fr-FR")}`,
    });
  } catch (error) {
    console.error("Erreur POST validate payment:", error);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}

// 3️⃣ DELETE : supprimer un paiement abandonné
export async function DELETE(req: NextRequest) {
  try {
    const adminId = await getCurrentUserId();
    if (!adminId) {
      return NextResponse.json({ error: "Non autorisé" }, { status: 401 });
    }

    const [admin] = await db
      .select({ isAdmin: users.isAdmin })
      .from(users)
      .where(eq(users.id, adminId))
      .limit(1);

    if (!admin?.isAdmin) {
      return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const paymentId = searchParams.get("id");

    if (!paymentId) {
      return NextResponse.json({ error: "ID manquant" }, { status: 400 });
    }

    await db.delete(payments).where(eq(payments.id, parseInt(paymentId, 10)));

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Erreur DELETE payment:", error);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}
