"use server";

import { revalidatePath } from "next/cache";
import { deleteAccount, setUserEmail } from "@/admin/users";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/session";
import { ReconnectRequiredError } from "@/lib/tokens";
import { SyncInProgressError, syncUser } from "@/releases/sync";

export type EmailState = { ok?: boolean; error?: string };

export async function updateUserEmail(_prev: EmailState, form: FormData): Promise<EmailState> {
  await requireAdmin();
  const res = await setUserEmail(String(form.get("userId") ?? ""), String(form.get("email") ?? ""));
  if (!res.ok) return { error: res.error };
  revalidatePath("/admin/users");
  return { ok: true };
}

export type DeleteUserState = { error?: string };

export async function deleteUser(_prev: DeleteUserState, form: FormData): Promise<DeleteUserState> {
  const admin = await requireAdmin();
  const userId = String(form.get("userId") ?? "");
  if (userId === admin.id) return { error: "Use Settings to delete your own account" };
  const res = await deleteAccount(userId);
  if (!res.ok) return { error: res.error };
  revalidatePath("/admin/users");
  return {};
}

export type SyncUserState = { message?: string; error?: string };

/** Admin "Sync now" for one user. Same work as the user's own button; the result shows on the Users page. */
export async function syncUserNow(_prev: SyncUserState, form: FormData): Promise<SyncUserState> {
  await requireAdmin();
  const userId = String(form.get("userId") ?? "");
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) return { error: "User not found" };
  try {
    const { newReleases: n } = await syncUser(userId);
    return { message: n === 0 ? "Up to date" : `${n} new release${n === 1 ? "" : "s"}` };
  } catch (err) {
    if (err instanceof SyncInProgressError) return { error: "A sync for them is already running" };
    if (err instanceof ReconnectRequiredError) {
      return { error: `They need to reconnect ${err.provider === "tidal" ? "TIDAL" : "Spotify"}` };
    }
    console.error("[sync] admin sync failed", err);
    return { error: "Sync failed. Try again in a few minutes." };
  } finally {
    revalidatePath("/admin/users");
  }
}
