import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { platformPrisma } from "../lib/platform-prisma.ts";
import { asyncHandler, HttpError } from "../lib/http.ts";
import { validate } from "../middleware/validate.ts";
import { requirePlatformUser } from "../middleware/platform-auth.ts";
import { runWithPrisma } from "../lib/prisma.ts";
import { getTenantPrisma, tenantDbPath } from "../lib/tenant-prisma.ts";
import {
  clearBusinessData,
  createBackup,
  databaseStatus,
  deleteBackup,
  getBackupFile,
  listBackups,
  restoreBackup,
} from "../lib/database.ts";

export const platformDatabaseRouter = Router({ mergeParams: true });

async function accountOr404(id: string) {
  const account = await platformPrisma.clientAccount.findUnique({ where: { id } });
  if (!account) throw new HttpError(404, "Account not found");
  return account;
}

function inAccount<T>(slug: string, fn: () => Promise<T>) {
  return runWithPrisma({ client: getTenantPrisma(slug), dbPath: tenantDbPath(slug) }, fn);
}

async function verifyPlatformPassword(userId: string, password: string) {
  const user = await platformPrisma.platformUser.findUnique({ where: { id: userId } });
  if (!user || user.status !== "active") throw new HttpError(401, "Unauthorized");
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) throw new HttpError(403, "Incorrect password");
  return user;
}

platformDatabaseRouter.get(
  "/status",
  asyncHandler(async (req, res) => {
    const account = await accountOr404(String(req.params.accountId));
    const status = await inAccount(account.slug, () => databaseStatus());
    res.json({ ...status, account: { id: account.id, name: account.name, slug: account.slug } });
  }),
);

platformDatabaseRouter.get(
  "/backups",
  asyncHandler(async (req, res) => {
    const account = await accountOr404(String(req.params.accountId));
    const data = await inAccount(account.slug, async () => listBackups());
    res.json({ data, total: data.length, page: 1, pageSize: data.length });
  }),
);

platformDatabaseRouter.post(
  "/backups",
  asyncHandler(async (req, res) => {
    const me = requirePlatformUser(req);
    const account = await accountOr404(String(req.params.accountId));
    const backup = await inAccount(account.slug, () =>
      createBackup({ kind: "manual", actorId: me.id, actorName: me.name }),
    );
    res.status(201).json(backup);
  }),
);

platformDatabaseRouter.get(
  "/backups/:backupId/download",
  asyncHandler(async (req, res) => {
    const account = await accountOr404(String(req.params.accountId));
    const name = String(req.params.backupId);
    const file = await inAccount(account.slug, async () => getBackupFile(name));
    res.download(file, name);
  }),
);

platformDatabaseRouter.post(
  "/backups/:backupId/restore",
  validate(z.object({ password: z.string().min(1) })),
  asyncHandler(async (req, res) => {
    const me = requirePlatformUser(req);
    await verifyPlatformPassword(me.id, (req.body as { password: string }).password);
    const account = await accountOr404(String(req.params.accountId));
    const result = await inAccount(account.slug, () =>
      restoreBackup(String(req.params.backupId), { id: me.id, name: me.name }),
    );
    res.json(result);
  }),
);

platformDatabaseRouter.delete(
  "/backups/:backupId",
  asyncHandler(async (req, res) => {
    const me = requirePlatformUser(req);
    const account = await accountOr404(String(req.params.accountId));
    const result = await inAccount(account.slug, () =>
      deleteBackup(String(req.params.backupId), { id: me.id, name: me.name }),
    );
    res.json(result);
  }),
);

platformDatabaseRouter.post(
  "/clear",
  validate(z.object({ password: z.string().min(1), confirm: z.literal("CLEAR") })),
  asyncHandler(async (req, res) => {
    const me = requirePlatformUser(req);
    await verifyPlatformPassword(me.id, (req.body as { password: string }).password);
    const account = await accountOr404(String(req.params.accountId));
    const result = await inAccount(account.slug, () =>
      clearBusinessData({ id: me.id, name: me.name }),
    );
    res.json(result);
  }),
);
