import { db } from "@/db";
import { apiLogs } from "@/db/schema";
import { and, eq, gte, sql, SQL } from "drizzle-orm";

/*
 * Limites basées sur la table api_logs existante (aucune migration nécessaire).
 * En cas de panne de la table, on laisse passer : mieux vaut ne pas bloquer les membres.
 */
type Filter = { userId?: number; ipAddress?: string; tag?: string };

export async function countEvents(endpoint: string, since: Date, filter: Filter) {
  const conditions: SQL[] = [eq(apiLogs.endpoint, endpoint), gte(apiLogs.createdAt, since)];
  if (filter.userId) conditions.push(eq(apiLogs.userId, filter.userId));
  if (filter.ipAddress) conditions.push(eq(apiLogs.ipAddress, filter.ipAddress));
  if (filter.tag) conditions.push(eq(apiLogs.errorMessage, filter.tag));
  try {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(apiLogs)
      .where(and(...conditions));
    return Number(row?.count || 0);
  } catch (error) {
    console.error("[rate-limit] lecture:", error);
    return 0;
  }
}

export async function recordEvent(endpoint: string, statusCode: number, filter: Filter) {
  try {
    await db.insert(apiLogs).values({
      endpoint,
      method: "POST",
      statusCode,
      durationMs: 0,
      userId: filter.userId ?? null,
      ipAddress: filter.ipAddress?.slice(0, 45) ?? null,
      errorMessage: filter.tag ?? null,
    });
  } catch (error) {
    console.error("[rate-limit] écriture:", error);
  }
}
