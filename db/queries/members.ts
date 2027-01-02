import { eq, inArray } from "drizzle-orm";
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
import { isUniqueViolation } from "@/lib/query-error";

export type Member = typeof membersTable.$inferSelect;

type EnsureMemberParams = {
  userId: string;
  email?: string | null;
  name?: string | null;
  profilePicture?: string | null;
  signedUpAt?: Date | null;
};

async function applyMemberProfileUpdates(
  row: Member,
  params: EnsureMemberParams
): Promise<Member> {
  const { userId, email, name, profilePicture, signedUpAt } = params;
  const updates: {
    signedUpAt?: Date;
    name?: string;
    email?: string;
    profilePicture?: string;
  } = {};

  if (!row.signedUpAt && signedUpAt) updates.signedUpAt = signedUpAt;
  if (!row.name && name) updates.name = name;
  if ((!row.email || row.email.endsWith("@placeholder.local")) && email) {
    updates.email = email;
  }
  if (!row.profilePicture && profilePicture) updates.profilePicture = profilePicture;

  if (Object.keys(updates).length === 0) return row;

  const [updated] = await db
    .update(membersTable)
    .set(updates)
    .where(eq(membersTable.userId, userId))
    .returning();
  return updated ?? row;
}

/**
 * Point an existing members row, and the rest of that person's LetsMeet data,
 * at a new Clerk user id. Used when the same email signs up again after the
 * previous Clerk account was removed.
 */
export async function reassignMemberUserId(fromUserId: string, toUserId: string) {
  if (fromUserId === toUserId) return;

  await db
    .update(groupsTable)
    .set({ ownerId: toUserId })
    .where(eq(groupsTable.ownerId, fromUserId));
  await db
    .update(eventsTable)
    .set({ organizerId: toUserId })
    .where(eq(eventsTable.organizerId, fromUserId));
  await db
    .update(groupMembersTable)
    .set({ userId: toUserId })
    .where(eq(groupMembersTable.userId, fromUserId));
  await db
    .update(groupMemberPhotosTable)
    .set({ userId: toUserId })
    .where(eq(groupMemberPhotosTable.userId, fromUserId));
  await db
    .update(eventAttendeesTable)
    .set({ userId: toUserId })
    .where(eq(eventAttendeesTable.userId, fromUserId));
  await db
    .update(eventNotesTable)
    .set({ userId: toUserId })
    .where(eq(eventNotesTable.userId, fromUserId));
  await db
    .update(messagesTable)
    .set({ senderUserId: toUserId })
    .where(eq(messagesTable.senderUserId, fromUserId));
  await db
    .update(messagesTable)
    .set({ recipientUserId: toUserId })
    .where(eq(messagesTable.recipientUserId, fromUserId));
  await db
    .update(notificationsTable)
    .set({ userId: toUserId })
    .where(eq(notificationsTable.userId, fromUserId));
  await db
    .update(membersTable)
    .set({ userId: toUserId })
    .where(eq(membersTable.userId, fromUserId));
}

export async function getMemberByEmail(email: string) {
  const normalized = email.trim();
  if (!normalized) return null;

  const [row] = await db
    .select()
    .from(membersTable)
    .where(eq(membersTable.email, normalized));
  return row ?? null;
}

async function reclaimMemberByEmail(
  params: EnsureMemberParams
): Promise<Member | null> {
  const email = params.email?.trim();
  if (!email) return null;

  const existingByEmail = await getMemberByEmail(email);
  if (!existingByEmail) return null;

  if (existingByEmail.userId !== params.userId) {
    await reassignMemberUserId(existingByEmail.userId, params.userId);
  }

  const reclaimed = await getMemberByUserId(params.userId);
  if (!reclaimed) return null;
  return applyMemberProfileUpdates(reclaimed, params);
}

/** Ensure there is a members row for this Clerk user id. */
export async function ensureMemberForUser(params: EnsureMemberParams) {
  const { userId, email, name, profilePicture, signedUpAt } = params;

  const existing = await getMemberByUserId(userId);
  if (existing) {
    return applyMemberProfileUpdates(existing, params);
  }

  const reclaimed = await reclaimMemberByEmail(params);
  if (reclaimed) return reclaimed;

  try {
    const [inserted] = await db
      .insert(membersTable)
      .values({
        userId,
        email: email ?? `${userId}@placeholder.local`,
        name: name ?? null,
        profilePicture: profilePicture ?? null,
        signedUpAt: signedUpAt ?? null,
      })
      .onConflictDoNothing({ target: membersTable.userId })
      .returning();

    if (inserted) return inserted;

    const raced = await getMemberByUserId(userId);
    if (raced) return applyMemberProfileUpdates(raced, params);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;

    const raced = await getMemberByUserId(userId);
    if (raced) return applyMemberProfileUpdates(raced, params);

    const reclaimedAfterConflict = await reclaimMemberByEmail(params);
    if (reclaimedAfterConflict) return reclaimedAfterConflict;

    throw error;
  }

  throw new Error("Could not create member record.");
}

export async function getMemberByUserId(userId: string) {
  const [row] = await db
    .select()
    .from(membersTable)
    .where(eq(membersTable.userId, userId));
  return row ?? null;
}

export async function updateMemberProfile(
  userId: string,
  data: {
    name?: string | null;
    profilePicture?: string | null;
    city?: string | null;
    interests?: string | null;
  }
) {
  await db
    .update(membersTable)
    .set(data)
    .where(eq(membersTable.userId, userId));
}

/** Backfill the members table with one row per distinct group member userId. */
export async function backfillMembersFromGroupMembers() {
  // Get distinct userIds from group_members
  const distinctGroupMembers = await db
    .selectDistinct({ userId: groupMembersTable.userId })
    .from(groupMembersTable);

  if (!distinctGroupMembers.length) return 0;

  const userIds = distinctGroupMembers.map((m) => m.userId);

  // Find which of these already exist in members
  const existingMembers = await db
    .select({ userId: membersTable.userId })
    .from(membersTable)
    .where(inArray(membersTable.userId, userIds));

  const existingUserIds = new Set(existingMembers.map((m) => m.userId));

  // Insert only missing userIds
  const toInsert = distinctGroupMembers
    .filter((m) => !existingUserIds.has(m.userId))
    .map((m) => ({
      userId: m.userId,
      // Temporary placeholder email to satisfy NOT NULL constraint.
      // You can later backfill real emails from Clerk if desired.
      email: `${m.userId}@placeholder.local`,
    }));

  if (!toInsert.length) return 0;

  await db.insert(membersTable).values(toInsert);
  return toInsert.length;
}
