import type { Config, Context } from "@netlify/functions";
import { and, asc, eq, sql } from "drizzle-orm";
import { db, customerWallets, profiles } from "../../db/index.js";
import { requireUser } from "../../lib/auth.js";
import { assertSameOrigin, error, isUuid, json, readJson } from "../../lib/http.js";
import { audit } from "../../lib/audit.js";
import { ASSETS, NETWORK_NAMES, maskAddress, validateWallet } from "../../lib/crypto-wallets.js";

const MAX_WALLETS = 50;
const out = (w: typeof customerWallets.$inferSelect) => ({
  id: w.id, asset: w.asset, network: w.network, networkName: NETWORK_NAMES[w.network] ?? w.network,
  address: w.address, memo: w.memo, createdAt: w.createdAt, updatedAt: w.updatedAt,
});
const isDup = (e: any) => e?.code === "23505" || e?.cause?.code === "23505";

// Every route is scoped to the logged-in customer's own Identity user id.
export default async (req: Request, ctx: Context) => {
  const user = await requireUser();
  if (user instanceof Response) return user;
  const id = ctx.params.id;
  const mine = () => db.select().from(customerWallets).where(eq(customerWallets.userId, user.id)).orderBy(asc(customerWallets.asset), asc(customerWallets.createdAt));

  if (req.method === "GET") return json({ wallets: (await mine()).map(out), assets: ASSETS, networkNames: NETWORK_NAMES });

  const bad = assertSameOrigin(req);
  if (bad) return bad;
  const log = (action: string, entityId: string, details: unknown) =>
    audit(null, { actorId: user.id, actorEmail: user.email, action, entityType: "customer_wallet", entityId, details });

  if (req.method === "POST" && !id) {
    const v = validateWallet(await readJson(req));
    if (typeof v === "string") return error(422, v);
    await db.insert(profiles).values({ userId: user.id, email: user.email, fullName: user.name ?? null }).onConflictDoNothing();
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(customerWallets).where(eq(customerWallets.userId, user.id));
    if (Number(n) >= MAX_WALLETS) return error(422, `You can save up to ${MAX_WALLETS} wallets.`);
    try {
      const [w] = await db.insert(customerWallets).values({ userId: user.id, ...v }).returning();
      await log("wallet_added", w.id, { asset: v.asset, network: v.network, address: maskAddress(v.address) });
      return json({ wallet: out(w) }, 201);
    } catch (e) {
      if (isDup(e)) return error(409, "You have already saved this wallet address.");
      throw e;
    }
  }

  if (!isUuid(id)) return error(404, "Wallet not found.");
  const own = and(eq(customerWallets.id, id!), eq(customerWallets.userId, user.id));

  if (req.method === "PUT") {
    const v = validateWallet(await readJson(req));
    if (typeof v === "string") return error(422, v);
    try {
      const [w] = await db.update(customerWallets).set({ ...v, updatedAt: new Date() }).where(own).returning();
      if (!w) return error(404, "Wallet not found.");
      await log("wallet_updated", w.id, { asset: v.asset, network: v.network, address: maskAddress(v.address) });
      return json({ wallet: out(w) });
    } catch (e) {
      if (isDup(e)) return error(409, "You have already saved this wallet address.");
      throw e;
    }
  }
  if (req.method === "DELETE") {
    const [w] = await db.delete(customerWallets).where(own).returning();
    if (!w) return error(404, "Wallet not found.");
    await log("wallet_removed", w.id, { asset: w.asset, network: w.network, address: maskAddress(w.address) });
    return json({ ok: true });
  }
  return error(405, "Method not allowed");
};

export const config: Config = { path: ["/api/wallets", "/api/wallets/:id"] };
