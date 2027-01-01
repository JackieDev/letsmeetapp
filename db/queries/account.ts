import { eq, inArray, or } from "drizzle-orm";
import { db } from "@/db";
import {
  eventAttendeesTable,
  eventNotesTable,
  eventsTable,
  groupMemberPhotosTable,
  groupMembersTable,
  groupsTable,
  membersTable,
  messagesTable,
  notificationsTable,
} from "@/db/schema";
import { addDays, getPausedDaysBetween, getTrialEndsAt } from "@/lib/free-trial";

export async function setMemberAccountPaused(userId: string, paused: boolean) {
  await db
    .update(membersTable)
    .set(
      paused
        ? { accountPausedAt: new Date(), billingStatus: "paused" }
        : { accountPausedAt: null }
    )
    .where(eq(membersTable.userId, userId));
}

/** Pause the existing members row. Does not insert a new member. */
export async function pauseMemberAccount(userId: string, now = new Date()) {
  const [updated] = await db
    .update(membersTable)
    .set({
      accountPausedAt: now,
      billingStatus: "paused",
    })
    .where(eq(membersTable.userId, userId))
    .returning();
  return updated ?? null;
}

/**
 * Resume a paused member account. Adds the paused days onto trialPausedDays
 * and recalculates billingPeriodEnd from the stored period end or free-trial end.
 */
export async function resumeMemberAccount(userId: string, now = new Date()) {
  const [member] = await db
    .select()
    .from(membersTable)
    .where(eq(membersTable.userId, userId));

  if (!member) return null;

  const restoredBillingStatus = member.accountCanceledAt ? "canceled" : "active";

  if (!member.accountPausedAt) {
    const [updated] = await db
      .update(membersTable)
      .set({
        accountPausedAt: null,
        billingStatus:
          member.billingStatus === "paused" ? restoredBillingStatus : member.billingStatus,
      })
      .where(eq(membersTable.userId, userId))
      .returning();
    return updated ?? member;
  }

  const pausedAt = new Date(member.accountPausedAt);
  const pausedDays = getPausedDaysBetween(pausedAt, now);
  const trialPausedDays = (member.trialPausedDays ?? 0) + pausedDays;

  const existingBillingPeriodEnd = member.billingPeriodEnd
    ? new Date(member.billingPeriodEnd)
    : null;
  const signedUpAt = member.signedUpAt ? new Date(member.signedUpAt) : null;

  let billingPeriodEnd = existingBillingPeriodEnd;
  if (pausedDays > 0) {
    if (existingBillingPeriodEnd) {
      billingPeriodEnd = addDays(existingBillingPeriodEnd, pausedDays);
    } else if (signedUpAt) {
      billingPeriodEnd = getTrialEndsAt(signedUpAt, trialPausedDays);
    }
  } else if (!existingBillingPeriodEnd && signedUpAt) {
    billingPeriodEnd = getTrialEndsAt(signedUpAt, trialPausedDays);
  }

  const updates: {
    accountPausedAt: null;
    billingStatus: string;
    trialPausedDays: number;
    billingPeriodEnd: Date | null;
    isPaidSubscriber?: boolean;
  } = {
    accountPausedAt: null,
    billingStatus: restoredBillingStatus,
    trialPausedDays,
    billingPeriodEnd,
  };

  if (billingPeriodEnd && billingPeriodEnd > now && member.isPaidSubscriber) {
    updates.isPaidSubscriber = true;
  } else if (
    pausedDays > 0 &&
    existingBillingPeriodEnd &&
    billingPeriodEnd &&
    billingPeriodEnd > now
  ) {
    updates.isPaidSubscriber = true;
  }

  const [updated] = await db
    .update(membersTable)
    .set(updates)
    .where(eq(membersTable.userId, userId))
    .returning();
  return updated ?? member;
}

export async function setMemberAccountCanceled(userId: string) {
  await db
    .update(membersTable)
    .set({ accountCanceledAt: new Date() })
    .where(eq(membersTable.userId, userId));
}

/** Clear pause and cancel after the member subscribes again. */
export async function clearMemberAccountClosure(userId: string) {
  await db
    .update(membersTable)
    .set({
      accountPausedAt: null,
      accountCanceledAt: null,
    })
    .where(eq(membersTable.userId, userId));
}

/**
 * Remove this member's LetsMeet data.
 * Groups they own are deleted. Events they organize in someone else's group
 * are handed to that group's owner.
 */
export async function deleteMemberAccountData(userId: string) {
  const organizedEvents = await db
    .select({ id: eventsTable.id, groupId: eventsTable.groupId })
    .from(eventsTable)
    .where(eq(eventsTable.organizerId, userId));

  if (organizedEvents.length > 0) {
    const groupIds = [...new Set(organizedEvents.map((event) => event.groupId))];
    const groups = await db
      .select({ id: groupsTable.id, ownerId: groupsTable.ownerId })
      .from(groupsTable)
      .where(inArray(groupsTable.id, groupIds));
    const ownerByGroupId = new Map(groups.map((group) => [group.id, group.ownerId]));

    for (const event of organizedEvents) {
      const ownerId = ownerByGroupId.get(event.groupId);
      if (!ownerId || ownerId === userId) continue;
      await db
        .update(eventsTable)
        .set({ organizerId: ownerId, updatedAt: new Date() })
        .where(eq(eventsTable.id, event.id));
    }
  }

  await db.delete(groupsTable).where(eq(groupsTable.ownerId, userId));
  await db.delete(groupMembersTable).where(eq(groupMembersTable.userId, userId));
  await db.delete(groupMemberPhotosTable).where(eq(groupMemberPhotosTable.userId, userId));
  await db.delete(eventAttendeesTable).where(eq(eventAttendeesTable.userId, userId));
  await db.delete(eventNotesTable).where(eq(eventNotesTable.userId, userId));
  await db
    .delete(messagesTable)
    .where(
      or(eq(messagesTable.senderUserId, userId), eq(messagesTable.recipientUserId, userId))
    );
  await db.delete(notificationsTable).where(eq(notificationsTable.userId, userId));
  await db.delete(membersTable).where(eq(membersTable.userId, userId));
}
