import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { payments } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { verifyPayDunyaInvoice } from "@/lib/paydunya";
import { activatePayment } from "@/lib/activate-payment";

export const dynamic = "force-dynamic";

// PayDunya envoie son IPN en formulaire (data[invoice][token]), parfois en JSON
async function readToken(req: NextRequest): Promise<string | null> {
  const query = req.nextUrl.searchParams.get("token");
  if (req.method !== "POST") return query;

  const raw = await req.text();
  try {
    const json = JSON.parse(raw);
    return json?.data?.invoice?.token || json?.invoice?.token || json?.token || query;
  } catch {
    const form = new URLSearchParams(raw);
    return form.get("data[invoice][token]") || form.get("token") || query;
  }
}

export async function POST(req: NextRequest) {
  try {
    const token = await readToken(req);
    if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) {
      return NextResponse.json({ error: "Token manquant" }, { status: 400 });
    }

    // Vérification officielle côté PayDunya : on ne croit jamais le contenu reçu
    const verification = await verifyPayDunyaInvoice(token);
    if (!verification?.invoice?.token) {
      return NextResponse.json({ error: "Facture non vérifiée" }, { status: 400 });
    }

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.paymentToken, verification.invoice.token))
      .limit(1);
    if (!payment) {
      return NextResponse.json({ error: "Paiement introuvable" }, { status: 404 });
    }

    await db
      .update(payments)
      .set({ webhookReceivedAt: new Date() })
      .where(eq(payments.id, payment.id));

    const status = String(verification.status || "").toLowerCase();

    if (status === "completed") {
      if (Number(verification.invoice.total_amount) < payment.amount) {
        return NextResponse.json({ error: "Montant incorrect" }, { status: 400 });
      }
      const result = await activatePayment(payment.id, "PayDunya confirmé");
      return NextResponse.json({ success: true, activated: result.activated });
    }

    if (status === "cancelled" || status === "failed") {
      await db
        .update(payments)
        .set({ status, updatedAt: new Date(), statusMessage: `PayDunya: ${status}` })
        .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")));
    }

    return NextResponse.json({ success: true, activated: false });
  } catch (error) {
    console.error("Webhook Error:", error);
    return NextResponse.json({ error: "Webhook Error" }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
