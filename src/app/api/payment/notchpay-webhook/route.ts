import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { payments } from "@/db/schema";
import { eq } from "drizzle-orm";
import { verifyNotchPaySignature } from "@/lib/notchpay";
import { activatePayment } from "@/lib/activate-payment";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-notch-signature") || "";

    // La signature est OBLIGATOIRE : sans elle, n'importe qui s'offrait le Premium
    if (!verifyNotchPaySignature(rawBody, signature)) {
      return NextResponse.json({ error: "Signature invalide" }, { status: 401 });
    }

    const { event, data } = JSON.parse(rawBody);
    if (event !== "payment.complete") {
      return NextResponse.json({ message: "Événement ignoré" });
    }

    const reference = String(data?.merchant_reference || data?.reference || "");
    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.merchantTransactionId, reference))
      .limit(1);
    if (!payment) {
      return NextResponse.json({ error: "Paiement introuvable" }, { status: 404 });
    }

    await activatePayment(payment.id, "NotchPay confirmé");
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Erreur Webhook NotchPay:", error);
    return NextResponse.json({ error: "Erreur interne webhook" }, { status: 500 });
  }
}
