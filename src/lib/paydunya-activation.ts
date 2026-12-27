import { sql } from "drizzle-orm";
import { db } from "@/db";

/**
 * Finalizes a PayDunya payment and grants its entitlement in one PostgreSQL
 * statement. The data-modifying CTEs are atomic even with the Neon HTTP driver,
 * which does not support interactive transactions.
 */
export async function finalizePayDunyaPayment(
  paymentId: number,
  metaEventId?: string
) {
  const result = await db.execute(sql`
    WITH claimed AS (
      UPDATE payments
      SET
        status = 'processing',
        meta_event_id = COALESCE(meta_event_id, ${metaEventId ?? null}),
        verified_at = NOW(),
        updated_at = NOW()
      WHERE id = ${paymentId} AND status = 'pending'
      RETURNING id, user_id, plan, billing_period, amount, currency, meta_event_id
    ),
    user_updated AS (
      UPDATE users AS u
      SET
        boost_end_at = CASE
          WHEN c.plan = 'boost' THEN
            GREATEST(COALESCE(u.boost_end_at, NOW()), NOW())
            + make_interval(hours => CASE c.billing_period
                WHEN '1h' THEN 1
                WHEN '3d' THEN 72
                WHEN '7d' THEN 168
                ELSE 24
              END)
          ELSE u.boost_end_at
        END,
        last_boost_at = CASE WHEN c.plan = 'boost' THEN NOW() ELSE u.last_boost_at END,
        is_premium = CASE WHEN c.plan <> 'boost' THEN TRUE ELSE u.is_premium END,
        premium_plan = CASE WHEN c.plan <> 'boost' THEN c.plan ELSE u.premium_plan END,
        premium_expires_at = CASE
          WHEN c.plan = 'boost' THEN u.premium_expires_at
          ELSE
            (CASE
              WHEN u.is_premium = TRUE AND u.premium_expires_at > NOW()
                THEN u.premium_expires_at
              ELSE NOW()
            END)
            + make_interval(months => CASE
                WHEN c.billing_period IN ('yearly', '1year', 'year') THEN 12
                WHEN c.billing_period IN ('3months', 'quarterly') THEN 3
                WHEN c.billing_period = '6months' THEN 6
                ELSE 1
              END)
        END,
        updated_at = NOW()
      FROM claimed AS c
      WHERE u.id = c.user_id
      RETURNING u.id, u.premium_expires_at, u.boost_end_at
    ),
    subscription_created AS (
      INSERT INTO subscriptions (
        user_id, plan, billing_period, amount, currency, status,
        starts_at, expires_at, auto_renew
      )
      SELECT
        c.user_id,
        c.plan,
        CASE WHEN c.billing_period IN ('yearly', '1year', 'year') THEN 'yearly' ELSE 'monthly' END,
        c.amount,
        COALESCE(c.currency, 'XOF'),
        'active',
        NOW(),
        u.premium_expires_at,
        FALSE
      FROM claimed AS c
      INNER JOIN user_updated AS u ON u.id = c.user_id
      WHERE c.plan <> 'boost'
      RETURNING id
    ),
    payment_completed AS (
      UPDATE payments AS p
      SET
        status = 'success',
        completed_at = NOW(),
        verified_at = NOW(),
        updated_at = NOW()
      FROM claimed AS c
      INNER JOIN user_updated AS u ON u.id = c.user_id
      WHERE p.id = c.id
      RETURNING p.id, p.meta_event_id
    )
    SELECT
      c.id AS "paymentId",
      c.user_id AS "userId",
      c.plan,
      c.billing_period AS "billingPeriod",
      c.amount,
      c.currency,
      pc.meta_event_id AS "metaEventId",
      u.premium_expires_at AS "premiumExpiresAt",
      u.boost_end_at AS "boostEndAt"
    FROM payment_completed AS pc
    INNER JOIN claimed AS c ON c.id = pc.id
    INNER JOIN user_updated AS u ON u.id = c.user_id
  `);

  const rows = (result as { rows?: Record<string, unknown>[] }).rows ?? [];
  return (rows[0] as {
    paymentId: number;
    userId: number;
    plan: string;
    billingPeriod: string;
    amount: number;
    currency: string;
    metaEventId: string | null;
    premiumExpiresAt: Date | null;
    boostEndAt: Date | null;
  } | undefined) ?? null;
}
