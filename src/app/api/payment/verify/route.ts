// src/app/api/payment/verify/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { payments } from '@/db/schema';
import { getCurrentUserId } from '@/lib/auth';
import { and, eq, or } from 'drizzle-orm';
import { activatePayment } from '@/lib/activate-payment';

export async function GET(req: NextRequest) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) {
      return NextResponse.json({ error: 'Non authentifié' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    // PayDunya ajoute ?token=, nos URLs de retour utilisent ?tx=
    const txn = searchParams.get('txn') || searchParams.get('tx') || searchParams.get('token');

    if (!txn) {
      return NextResponse.json({ error: 'Transaction ID manquant' }, { status: 400 });
    }

    console.log('Verification pour txn:', txn);

    const paymentResult = await db
      .select()
      .from(payments)
      .where(
        or(
          eq(payments.merchantTransactionId, txn),
          eq(payments.paymentToken, txn)
        )
      )
      .limit(1);

    if (!paymentResult[0]) {
      return NextResponse.json({ error: 'Paiement non trouvé' }, { status: 404 });
    }

    const payment = paymentResult[0];

    if (payment.userId !== userId) {
      return NextResponse.json({ error: 'Non autorisé' }, { status: 403 });
    }

    // ✅ Si déjà success en DB (probablement traité par le webhook)
    if (payment.status === 'success') {
      return NextResponse.json({
        success: true,
        status: 'success',
        plan: payment.plan,
        billingPeriod: payment.billingPeriod,
        metaEventId: payment.metaEventId,
        amount: payment.amount,
      });
    }

    // Vérifier via PayDunya API
    if (payment.paymentToken) {
      const mode = process.env.PAYDUNYA_MODE || 'test';
      const paydunyaUrl = mode === 'live'
        ? `https://app.paydunya.com/api/v1/checkout-invoice/confirm/${payment.paymentToken}`
        : `https://app.paydunya.com/sandbox-api/v1/checkout-invoice/confirm/${payment.paymentToken}`;

      const paydunyaResponse = await fetch(paydunyaUrl, {
        method: 'GET',
        headers: {
          'PAYDUNYA-MASTER-KEY': process.env.PAYDUNYA_MASTER_KEY || '',
          'PAYDUNYA-PUBLIC-KEY': process.env.PAYDUNYA_PUBLIC_KEY || '',
          'PAYDUNYA-PRIVATE-KEY': process.env.PAYDUNYA_PRIVATE_KEY || '',
          'PAYDUNYA-TOKEN': process.env.PAYDUNYA_TOKEN || '',
          'Content-Type': 'application/json',
        },
      });

      const statusData = await paydunyaResponse.json();
      console.log('Statut PayDunya:', statusData);

      const paydunyaStatus = statusData?.status?.toLowerCase() || '';
      let interpretedStatus: 'pending' | 'success' | 'failed' | 'cancelled' = 'pending';

      if (paydunyaStatus === 'completed') {
        interpretedStatus = 'success';
      } else if (paydunyaStatus === 'cancelled' || paydunyaStatus === 'canceled') {
        interpretedStatus = 'cancelled';
      } else if (paydunyaStatus === 'failed' || paydunyaStatus === 'expired') {
        interpretedStatus = 'failed';
      }

      let capiEventId = payment.metaEventId;

      if (interpretedStatus === 'success') {
        const result = await activatePayment(payment.id, 'PayDunya confirmé (retour client)');
        if (result.activated) capiEventId = result.eventId;
      } else if (interpretedStatus !== 'pending' && payment.status === 'pending') {
        await db
          .update(payments)
          .set({ status: interpretedStatus, verifiedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')));
      }

      return NextResponse.json({
        success: interpretedStatus === 'success',
        status: interpretedStatus,
        plan: payment.plan,
        billingPeriod: payment.billingPeriod,
        amount: payment.amount,
        metaEventId: capiEventId, // ← Renvoie l'eventId pour le Pixel
      });
    }

    return NextResponse.json({
      success: false,
      status: payment.status,
      metaEventId: payment.metaEventId,
    });

  } catch (error) {
    console.error('Erreur vérification paiement:', error);
    return NextResponse.json(
      { error: 'Erreur serveur' },
      { status: 500 }
    );
  }
}
