"use server";

import { auth, clerkClient } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  deleteMemberAccountData,
  pauseMemberAccount,
  resumeMemberAccount,
  setMemberAccountCanceled,
} from "@/db/queries/account";
import { updateMemberBillingStatus } from "@/db/queries/billing";
import {
  getMemberByEmail,
  getMemberByUserId,
  reassignMemberUserId,
} from "@/db/queries/members";
import { cancelUserSubscription } from "@/lib/cancel-user-subscription";
import { getClerkUserDetails } from "@/lib/clerk-user";
import { provisionMemberFromClerk } from "@/lib/provision-member";
import { logServerError } from "@/lib/query-error";

export type AccountActionResult = { ok: true } | { ok: false; error: string };

function revalidateAccountPaths() {
  revalidatePath("/billing");
  revalidatePath("/dashboard");
  revalidatePath("/");
  revalidatePath("/groups");
  revalidatePath("/calendar");
}

async function applySubscriptionCancel(
  userId: string,
  endNow: boolean
): Promise<AccountActionResult> {
  const canceled = await cancelUserSubscription(userId, endNow);
  if (!canceled.ok) return canceled;
  if (!canceled.changed) return { ok: true };

  const member = await getMemberByUserId(userId);
  await updateMemberBillingStatus({
    userId,
    isPaidSubscriber: canceled.isPaidSubscriber,
    billingCustomerId: member?.billingCustomerId ?? null,
    billingSubscriptionId: canceled.billingSubscriptionId,
    billingPlanId: canceled.billingPlanId,
    billingStatus: canceled.billingStatus,
    billingPeriodEnd: canceled.billingPeriodEnd,
  });

  return { ok: true };
}

/** Find the existing members row for this Clerk user. Does not insert. */
async function getExistingMemberForAccountAction(userId: string) {
  const member = await getMemberByUserId(userId);
  if (member) return member;

  const { email } = await getClerkUserDetails(userId);
  if (!email) return null;

  const byEmail = await getMemberByEmail(email);
  if (!byEmail) return null;

  if (byEmail.userId !== userId) {
    await reassignMemberUserId(byEmail.userId, userId);
  }

  return getMemberByUserId(userId);
}

export async function pauseAccount(): Promise<AccountActionResult> {
  const { userId } = await auth();
  if (!userId) return { ok: false, error: "You must be signed in." };

  try {
    const member = await getExistingMemberForAccountAction(userId);
    if (!member) {
      return { ok: false, error: "Could not find your account." };
    }

    const canceled = await applySubscriptionCancel(userId, false);
    if (!canceled.ok) {
      logServerError("pauseAccount", canceled.error);
      return { ok: false, error: "Could not pause your account." };
    }

    const paused = await pauseMemberAccount(userId);
    if (!paused) {
      return { ok: false, error: "Could not find your account." };
    }

    revalidateAccountPaths();
    return { ok: true };
  } catch (error) {
    logServerError("pauseAccount", error);
    return { ok: false, error: "Could not pause your account." };
  }
}

export async function resumeAccount(): Promise<AccountActionResult> {
  const { userId } = await auth();
  if (!userId) return { ok: false, error: "You must be signed in." };

  try {
    const member = await getExistingMemberForAccountAction(userId);
    if (!member) {
      return { ok: false, error: "Could not find your account." };
    }

    await resumeMemberAccount(userId);
    revalidateAccountPaths();
    return { ok: true };
  } catch (error) {
    logServerError("resumeAccount", error);
    return { ok: false, error: "Could not resume your account." };
  }
}

export async function cancelAccount(): Promise<AccountActionResult> {
  const { userId } = await auth();
  if (!userId) return { ok: false, error: "You must be signed in." };

  try {
    await provisionMemberFromClerk(userId);

    const canceled = await applySubscriptionCancel(userId, false);
    if (!canceled.ok) {
      logServerError("cancelAccount", canceled.error);
      return { ok: false, error: "Could not cancel your account." };
    }

    await setMemberAccountCanceled(userId);
    revalidateAccountPaths();
    return { ok: true };
  } catch (error) {
    logServerError("cancelAccount", error);
    return { ok: false, error: "Could not cancel your account." };
  }
}

const deleteAccountSchema = z.object({
  confirmation: z.literal("delete"),
});

export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;

export async function deleteAccount(input: DeleteAccountInput): Promise<AccountActionResult> {
  const parsed = deleteAccountSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Type delete to confirm." };
  }

  const { userId } = await auth();
  if (!userId) return { ok: false, error: "You must be signed in." };

  const canceled = await applySubscriptionCancel(userId, true);
  if (!canceled.ok) return canceled;

  await deleteMemberAccountData(userId);

  try {
    const client = await clerkClient();
    await client.users.deleteUser(userId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not delete the sign-in account.";
    return {
      ok: false,
      error: `Your LetsMeet data was removed, but the sign-in account could not be deleted. ${message}`,
    };
  }

  revalidateAccountPaths();
  return { ok: true };
}
