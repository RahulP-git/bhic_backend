import { AppError } from "../../common/errors.js";
import { ObjectId } from "mongodb";
import { moneyToRupees, parseDate, roundRupees, serialize, toObjectId } from "../../common/mongo.js";
import { normalizeMobileNumber, optionalString, requireString } from "../../common/validation.js";
import { getDatabase, withTransaction } from "../../db/mongo.js";
import { createWhatsAppMessage } from "../../models/whatsapp-messages.model.js";
import { createNotification, countNotifications, listNotifications, markAllNotificationsRead, markNotificationRead } from "../../models/notifications.model.js";
import { countActiveMembers, countMembers, createMember, findMember, listMemberPreviews, listMembers, updateMember } from "../../models/group-members.model.js";
import { createGroup, findGroup, findGroupById, listGroups, updateGroup } from "../../models/groups.model.js";
import { createCycles, findCycle, listCycles, updateCycle } from "../../models/cycles.model.js";
import { createParticipants, findParticipant, listParticipants, updateParticipant } from "../../models/cycle-participants.model.js";
import { correctCollection, findCollection, listCollections } from "../../models/cash-collections.model.js";
import { correctWinner, createWinner, findWinner, hasMemberWon, listWinners, updateWinner } from "../../models/winners.model.js";
import { createDistribution, createDistributionItems, findDistribution, listDistributionItems, updateDistribution } from "../../models/distributions.model.js";
import { writeAuditLog } from "../../models/audit-logs.model.js";
import { findUserById } from "../../models/users.model.js";
import { notifyManagerAndQueueMemberWhatsApp } from "../notifications/notification.service.js";
import { collectionNumber, getExcludedWinnerIds, isCollectionComplete, normalizeParticipantCollection, sortCompletedCycleHistory, summarizeParticipantCollections } from "./collection-state.js";
import { calculateDistributionAmounts } from "./distribution-calculations.js";

const now = () => new Date();
const dateOnlyInTimezone = (date, timezone = "Asia/Kolkata") => new Date(date).toLocaleDateString("en-CA", { timeZone: timezone });
const page = (value, fallback, max) => Math.min(Math.max(Number(value) || fallback, 1), max);
const toPublic = (value) => serialize(value);
const distributionItemBaseAmount = (item) => Number(item.amount ?? item.baseAmount ?? 0);
const distributionItemPayableAmount = (item) => Number(item.totalAmount ?? item.finalAmount ?? item.amount ?? item.baseAmount ?? 0);

// A manager is a real member of every group they own. This also repairs groups
// created before manager membership was introduced, so all member-consuming
// endpoints see the same first member without requiring a manual migration.
const ensureManagerMember = async (group, userId) => {
  const members = getDatabase().collection("group_members");
  const existing = await members.findOne({ groupId: group._id, managerUserId: userId });
  if (existing) {
    await members.updateMany(
      { groupId: group._id, memberOrder: { $exists: false }, isManager: { $ne: true } },
      { $set: { isManager: false, memberOrder: 1, updatedAt: now() } },
    );
    return existing;
  }

  const user = await findUserById(userId);
  if (!user?.mobileNumber) return null;
  const normalizedPrimaryContact = normalizeMobileNumber(user.mobileNumber);
  const nowValue = now();
  const contactMatch = await members.findOne({ groupId: group._id, normalizedPrimaryContact });
  if (contactMatch) {
    const updated = await members.findOneAndUpdate(
      { _id: contactMatch._id },
      { $set: { managerUserId: userId, isManager: true, memberOrder: 0, updatedAt: nowValue } },
      { returnDocument: "after" },
    );
    await members.updateMany(
      { groupId: group._id, memberOrder: { $exists: false }, isManager: { $ne: true } },
      { $set: { isManager: false, memberOrder: 1, updatedAt: now() } },
    );
    return updated.value || updated;
  }

  const member = {
    groupId: group._id,
    managerUserId: userId,
    isManager: true,
    memberOrder: 0,
    fullName: user.managerName || "Group Manager",
    primaryContactNumber: user.mobileNumber,
    normalizedPrimaryContact,
    optionalContactNumber: undefined,
    address: "Group Manager",
    description: "Logged-in group manager",
    membershipStatus: "ACTIVE",
    allocationStatus: "NOT_ALLOCATED",
    wonCycleIds: [],
    joinedAt: nowValue,
    createdAt: nowValue,
    updatedAt: nowValue,
  };
  const result = await members.insertOne(member);
  await members.updateMany(
    { groupId: group._id, memberOrder: { $exists: false }, isManager: { $ne: true } },
    { $set: { isManager: false, memberOrder: 1, updatedAt: now() } },
  );
  return { ...member, _id: result.insertedId };
};

const ensureGroup = async (groupId, managerId) => {
  const group = await findGroup(toObjectId(groupId, "groupId"), managerId);
  if (!group) throw new AppError("NOT_FOUND", "Group not found", 404);
  await ensureManagerMember(group, managerId);
  return group;
};

const ensureCycle = async (cycleId, managerId) => {
  const cycle = await findCycle(toObjectId(cycleId, "cycleId"));
  if (!cycle) throw new AppError("NOT_FOUND", "Cycle not found", 404);
  await ensureGroup(cycle.groupId, managerId);
  return cycle;
};

const scheduledDate = (date, time, timezone) => {
  const suffix = timezone === "Asia/Kolkata" ? "+05:30" : "Z";
  return new Date(`${date}T${time}:00${suffix}`);
};

const addMonths = (date, months) => {
  const result = new Date(date);
  const originalDay = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(originalDay, lastDay));
  return result;
};

const addDays = (date, days) => {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
};

const normalizeTimeDigits = (value) => String(value)
  .replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - "०".charCodeAt(0)))
  .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - "٠".charCodeAt(0)));

const normalizeStartTime = (value) => {
  const input = normalizeTimeDigits(requireString(value, "startTime", { min: 4, max: 12 })).trim().toUpperCase();
  const meridianMatch = input.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (meridianMatch) {
    let hours = Number(meridianMatch[1]);
    const minutes = Number(meridianMatch[2]);
    if (hours < 1 || hours > 12 || minutes > 59) throw new AppError("VALIDATION_ERROR", "startTime must be a valid time", 400);
    if (meridianMatch[3] === "AM" && hours === 12) hours = 0;
    if (meridianMatch[3] === "PM" && hours !== 12) hours += 12;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  }

  const twentyFourHourMatch = input.match(/^(\d{2}):(\d{2})$/);
  if (!twentyFourHourMatch) throw new AppError("VALIDATION_ERROR", "startTime must use HH:mm or h:mm AM/PM", 400);
  const hours = Number(twentyFourHourMatch[1]);
  const minutes = Number(twentyFourHourMatch[2]);
  if (hours > 23 || minutes > 59) throw new AppError("VALIDATION_ERROR", "startTime must be a valid time", 400);
  return input;
};

const validateGroupInput = (body) => {
  const name = requireString(body.name, "name", { min: 2, max: 150 });
  const startDate = requireString(body.startDate, "startDate", { min: 10, max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new AppError("VALIDATION_ERROR", "startDate must use YYYY-MM-DD", 400);
  const startTime = normalizeStartTime(body.startTime);
  const timezone = requireString(body.timezone || "Asia/Kolkata", "timezone", { min: 3, max: 100 });
  const cyclePeriod = body.cyclePeriod || body.frequency || "MONTHLY";
  const supportedPeriods = ["DAILY", "EVERY_10_DAYS", "EVERY_15_DAYS", "MONTHLY", "WEEKLY"];
  if (!supportedPeriods.includes(cyclePeriod)) throw new AppError("VALIDATION_ERROR", "cyclePeriod must be DAILY, EVERY_10_DAYS, EVERY_15_DAYS, or MONTHLY", 400);
  const defaultIntervalDays = { DAILY: 1, EVERY_10_DAYS: 10, EVERY_15_DAYS: 15, WEEKLY: 7 }[cyclePeriod] || null;
  const requestedIntervalDays = body.cycleIntervalDays === undefined || body.cycleIntervalDays === null ? defaultIntervalDays : Number(body.cycleIntervalDays);
  if (defaultIntervalDays && (!Number.isInteger(requestedIntervalDays) || requestedIntervalDays !== defaultIntervalDays)) {
    throw new AppError("VALIDATION_ERROR", `${cyclePeriod} must use a ${defaultIntervalDays}-day interval`, 400);
  }
  const cycleIntervalDays = defaultIntervalDays;
  const contributionAmount = moneyToRupees(body.contributionAmount, "contributionAmount");
  const controlledAmount = body.controlledAmount === undefined || body.controlledAmount === null
    ? 0
    : moneyToRupees(body.controlledAmount, "controlledAmount");
  const memberLimit = body.memberLimit === undefined || body.memberLimit === null ? 1 : Number(body.memberLimit);
  if (!Number.isInteger(memberLimit) || memberLimit < 1 || memberLimit > 1000) {
    throw new AppError("VALIDATION_ERROR", "memberLimit must be an integer between 1 and 1000", 400);
  }
  const totalBhicAmount = contributionAmount * memberLimit;
  if (contributionAmount <= 0 || totalBhicAmount <= 0) throw new AppError("VALIDATION_ERROR", "Financial amounts must be greater than zero", 400);
  const rules = body.rules && typeof body.rules === "object" && !Array.isArray(body.rules) ? body.rules : {};
  return { name, description: optionalString(body.description, "description", { max: 1000 }), startDate, startTime, timezone, cyclePeriod, cycleIntervalDays, contributionAmount, controlledAmount, totalBhicAmount, memberLimit, rules };
};

const buildCycles = (groupId, input, count, startNumber = 1) => {
  const first = scheduledDate(input.startDate, input.startTime, input.timezone);
  return Array.from({ length: count }, (_, index) => {
    const cycleOffset = index + startNumber - 1;
    const scheduledStart = input.cyclePeriod === "MONTHLY"
      ? addMonths(first, cycleOffset)
      : addDays(first, input.cycleIntervalDays * cycleOffset);
    return {
      groupId,
      bhicNumber: startNumber + index,
      scheduledStart,
      status: "SCHEDULED",
      baseTotalAmount: input.contributionAmount * input.memberLimit,
      openingRemainingAmount: 0,
      remainingAmount: 0,
      expectedTotal: input.contributionAmount * input.memberLimit,
      totalCollected: 0,
      totalOutstanding: input.contributionAmount * input.memberLimit,
      activeRuleVersion: 1,
      createdAt: now(),
      updatedAt: now(),
    };
  });
};

const associateMembersWithGroup = async (groupId, memberIds, userId, requestId) => {
  const membersCollection = getDatabase().collection("group_members");
  const nowValue = now();
  const objectIds = memberIds.map((id) => toObjectId(id, "memberId"));
  const existingMembers = await membersCollection.find({ _id: { $in: objectIds } }).toArray();
  if (existingMembers.length !== objectIds.length) {
    throw new AppError("NOT_FOUND", "One or more members not found", 404);
  }
  for (const member of existingMembers) {
    if (member.groupId !== null && member.groupId !== undefined) {
      throw new AppError("INVALID_STATE", `Member ${member.fullName || member._id} is already assigned to a group`, 409);
    }
  }
  const phones = existingMembers.map((m) => m.normalizedPrimaryContact);
  if (new Set(phones).size !== phones.length) {
    throw new AppError("VALIDATION_ERROR", "Duplicate mobile numbers among selected members", 400);
  }
  const updates = existingMembers.map((member, index) => ({
    updateOne: {
      filter: { _id: member._id },
      update: {
        $set: {
          groupId: groupId,
          membershipStatus: "ACTIVE",
          memberOrder: index + 1,
          updatedAt: nowValue,
        },
      },
    },
  }));
  if (updates.length) {
    await membersCollection.bulkWrite(updates);
  }
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "MEMBERS_ASSIGNED_TO_GROUP", entityType: "GROUP", entityId: groupId, requestId, afterSummary: { memberCount: existingMembers.length } });
};

export const createBhicGroup = async (body, userId, requestId) => {
  const input = validateGroupInput(body);
  const createdAt = now();

  // Optionally pre-assign already-registered (unassigned) members to this group.
  // When provided, memberLimit = manager + selected members.
  const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String).filter(Boolean) : [];
  let effectiveMemberLimit = input.memberLimit;
  if (memberIds.length > 0) {
    effectiveMemberLimit = memberIds.length + 1;
  }

  const group = { ...input, managerId: userId, status: "ACTIVE", currentCycleNumber: 1, activeRuleVersion: 1, createdAt, updatedAt: createdAt, memberLimit: effectiveMemberLimit };
  const result = await createGroup(group);
  const groupId = result.insertedId;
  await getDatabase().collection("group_rule_versions").insertOne({ groupId, version: 1, ...input.rules, effectiveFrom: createdAt, createdBy: userId, createdAt });

  const managerMember = await ensureManagerMember({ ...group, _id: groupId }, userId);
  const managerMemberId = managerMember._id ? managerMember._id.toString() : null;

  // Associate pre-registered members with this group (skip the manager if present)
  const memberIdsToAssociate = memberIds.filter((id) => id !== managerMemberId);
  if (memberIdsToAssociate.length > 0) {
    await associateMembersWithGroup(groupId, memberIdsToAssociate, userId, requestId);
    effectiveMemberLimit = 1 + memberIdsToAssociate.length;
    await updateGroup(groupId, { memberLimit: effectiveMemberLimit });
    group.memberLimit = effectiveMemberLimit;
  }

  await createCycles(buildCycles(groupId, { ...input, memberLimit: effectiveMemberLimit }, effectiveMemberLimit));
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "GROUP_CREATED", entityType: "GROUP", entityId: groupId, requestId });
  return toPublic({ ...group, _id: groupId });
};

export const getGroups = async (userId, query) => {
  const limit = page(query.limit, 20, 100);
  const pageNumber = page(query.page, 1, 1000000);
  const filter = query.status ? { status: query.status } : {};
  if (query.search) filter.name = { $regex: String(query.search).trim(), $options: "i" };
  const items = await listGroups(userId, filter, (pageNumber - 1) * limit, limit);
  const summaries = await Promise.all(items.map(async (group) => {
    const [memberCount, activeMemberCount, cycles] = await Promise.all([
      countMembers(group._id, { membershipStatus: { $ne: "REMOVED" } }),
      countActiveMembers(group._id),
      listCycles(group._id),
    ]);
    const currentCycle = cycles.find((cycle) => !["COMPLETED", "CANCELLED"].includes(cycle.status)) || cycles[cycles.length - 1] || null;
    return {
      groupId: group._id,
      name: group.name,
      memberCount,
      activeMemberCount,
      contributionAmount: group.contributionAmount,
      controlledAmount: group.controlledAmount || 0,
      totalBhicAmount: group.totalBhicAmount,
      currentCycleId: currentCycle?._id || null,
      currentCycleNumber: currentCycle?.bhicNumber || null,
      currentCycleStatus: currentCycle?.status || null,
      nextScheduledDateTime: currentCycle?.scheduledStart || null,
    };
  }));
  return { hasGroups: summaries.length > 0, groups: toPublic(summaries) };
};

export const getGroup = async (groupId, userId) => toPublic(await ensureGroup(groupId, userId));

export const getGroupDetails = async (groupId, userId) => {
  const group = await ensureGroup(groupId, userId);
  const [members, cycles] = await Promise.all([
    listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, group.memberLimit),
    listCycles(group._id),
  ]);
  let currentCycle = cycles.find((cycle) => !["COMPLETED", "CANCELLED"].includes(cycle.status))
    || cycles[cycles.length - 1]
    || null;
  const collectionState = currentCycle ? await reconcileCollectionState(currentCycle) : null;
  let workflow = getWorkflowState(cycles);
  if (collectionState) {
    currentCycle = collectionState.cycle;
    const cycleIndex = cycles.findIndex((item) => item._id.toString() === currentCycle._id.toString());
    if (cycleIndex >= 0) cycles[cycleIndex] = currentCycle;
    workflow = getWorkflowState(cycles);
  }
  const nextScheduledDateTime = currentCycle?.scheduledStart || null;
  const nextScheduledAt = nextScheduledDateTime ? new Date(nextScheduledDateTime) : null;
  const timeRemainingSeconds = nextScheduledAt
    ? Math.max(0, Math.floor((nextScheduledAt.getTime() - Date.now()) / 1000))
    : null;
  const totalMembers = members.length;
  const baseTotalAmount = roundRupees(group.totalBhicAmount || group.contributionAmount * group.memberLimit);
  const totalAmount = baseTotalAmount;
  const contributedAmount = collectionState?.totalCollected || 0;
  const remainingAmount = roundRupees(
    currentCycle?.remainingAmount ?? currentCycle?.openingRemainingAmount ?? 0,
  );

  return toPublic({
    groupId: group._id,
    bhishiName: group.name,
    bhishiNumber: currentCycle?.bhicNumber || group.currentCycleNumber || null,
    startDate: group.startDate,
    nextDateTime: nextScheduledDateTime,
    timeRemainingSeconds,
    totalAmount,
    baseTotalAmount,
    remainingAmount,
    contributedAmount,
    totalMembers,
    declaredMemberCount: group.memberLimit,
    remainingMemberSlots: Math.max(0, group.memberLimit - totalMembers),
    canAddMembers: totalMembers < group.memberLimit,
    contributionAmount: group.contributionAmount,
    frequency: group.cyclePeriod,
    timezone: group.timezone,
    status: group.status,
    cycle: currentCycle ? {
      cycleId: currentCycle._id,
      bhishiNumber: currentCycle.bhicNumber,
      status: currentCycle.status,
      scheduledStart: currentCycle.scheduledStart,
      expectedAmount: roundRupees(currentCycle.expectedTotal || totalAmount),
      collectedAmount: contributedAmount,
      outstandingAmount: collectionState?.totalOutstanding || 0,
      baseTotalAmount,
      openingRemainingAmount: roundRupees(currentCycle.openingRemainingAmount || 0),
      remainingAmount,
    } : null,
    workflow,
    members,
  });
};

const getExpectedCycleDate = (group, bhishiNumber) => {
  const first = scheduledDate(group.startDate, group.startTime, group.timezone);
  const offset = Math.max(0, bhishiNumber - 1);
  if (group.cyclePeriod === "MONTHLY") return addMonths(first, offset);
  const intervalDays = group.cycleIntervalDays || (group.cyclePeriod === "WEEKLY" ? 7 : 1);
  return addDays(first, intervalDays * offset);
};

export const createHistoricalCycleEntry = async (groupId, body, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  const bhishiNumber = Number(body.bhishiNumber);
  if (!Number.isInteger(bhishiNumber) || bhishiNumber < 1) throw new AppError("VALIDATION_ERROR", "bhishiNumber must be a positive integer", 400);
  const eventDateTime = parseDate(body.eventDateTime, "eventDateTime");
  if (eventDateTime >= now()) throw new AppError("VALIDATION_ERROR", "eventDateTime must be in the past", 400);
  const database = getDatabase();
  const existingCycle = await database.collection("cycles").findOne({ groupId: group._id, bhicNumber: bhishiNumber });

  const expectedCycleDate = getExpectedCycleDate(group, bhishiNumber);
  if (eventDateTime.getTime() !== expectedCycleDate.getTime()) {
    throw new AppError("VALIDATION_ERROR", "eventDateTime must match the group's cycle period and start time", 400);
  }

  const totalAmount = existingCycle?.expectedTotal || group.totalBhicAmount;
  if (body.totalAmount !== undefined && moneyToRupees(body.totalAmount, "totalAmount") !== totalAmount) {
    throw new AppError("VALIDATION_ERROR", `totalAmount must equal the backend total ${totalAmount}`, 409);
  }
  const receivedAmount = moneyToRupees(body.receivedAmount, "receivedAmount");
  if (totalAmount <= 0) throw new AppError("VALIDATION_ERROR", "totalAmount must be greater than zero", 400);
  if (receivedAmount <= 0 || receivedAmount > totalAmount) throw new AppError("VALIDATION_ERROR", "receivedAmount must be greater than zero and cannot exceed totalAmount", 400);
  const remainingAmount = roundRupees(totalAmount - receivedAmount);
  const interestRate = body.interestRate === undefined ? 0 : Number(body.interestRate);
  if (!Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100) throw new AppError("VALIDATION_ERROR", "interestRate must be between 0 and 100", 400);

  const winnerMemberId = toObjectId(body.winnerMemberId, "winnerMemberId");
  const activeMembers = await listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, 1000);
  const membersById = new Map(activeMembers.map((member) => [member._id.toString(), member]));
  const winnerMember = membersById.get(winnerMemberId.toString());
  if (!winnerMember) throw new AppError("VALIDATION_ERROR", "winnerMemberId must be an active member of this group", 400);

  const distributionItems = Array.isArray(body.distributionItems) ? body.distributionItems : [];
  const seenMemberIds = new Set();
  let distributedAmount = 0;
  let interestAmount = 0;
  const normalizedItems = distributionItems.map((item, index) => {
    const memberId = toObjectId(item.memberId, `distributionItems[${index}].memberId`);
    const memberKey = memberId.toString();
    if (seenMemberIds.has(memberKey)) throw new AppError("DUPLICATE_MEMBER", `Member ${memberKey} appears more than once in distributionItems`, 409);
    seenMemberIds.add(memberKey);
    if (memberKey === winnerMemberId.toString()) throw new AppError("VALIDATION_ERROR", "Winner cannot be included in distributionItems", 409);
    const member = membersById.get(memberKey);
    if (!member) throw new AppError("VALIDATION_ERROR", `distributionItems member ${memberKey} must be an active group member`, 400);
    const amount = moneyToRupees(item.amount, `distributionItems[${index}].amount`);
    const itemInterestAmount = roundRupees((amount * interestRate) / 100);
    const totalItemAmount = roundRupees(amount + itemInterestAmount);
    distributedAmount += amount;
    interestAmount += itemInterestAmount;
    return { memberId, amount, interestRate, interestAmount: itemInterestAmount, totalAmount: totalItemAmount, status: "PAID", member };
  });
  distributedAmount = roundRupees(distributedAmount);
  interestAmount = roundRupees(interestAmount);
  if (distributedAmount !== remainingAmount) {
    throw new AppError("VALIDATION_ERROR", `Distribution amount must equal remainingAmount ${remainingAmount}`, 409);
  }

  if (existingCycle && existingCycle.status !== "SCHEDULED") throw new AppError("DUPLICATE_BHISHI_NUMBER", "Bhishi number already exists", 409);
  const duplicateDate = await database.collection("cycles").findOne({ groupId: group._id, scheduledStart: eventDateTime, ...(existingCycle ? { _id: { $ne: existingCycle._id } } : {}) });
  if (duplicateDate) throw new AppError("DUPLICATE_BHISHI_DATE", "Bhishi date and time already exists", 409);

  const cycleId = existingCycle?._id;
  const winnerId = new ObjectId();
  const distributionId = new ObjectId();
  const settlementId = new ObjectId();
  const completedAt = eventDateTime;
  const cycle = {
    groupId: group._id,
    bhicNumber: bhishiNumber,
    scheduledStart: eventDateTime,
    actualStart: eventDateTime,
    status: "COMPLETED",
    historicalEntry: true,
    expectedTotal: totalAmount,
    totalCollected: totalAmount,
    totalOutstanding: 0,
    winnerId,
    winnerBidAmount: remainingAmount,
    winnerPayoutAmount: receivedAmount,
    remainingAmount,
    completedAt,
    completionDecision: "HISTORICAL_ENTRY",
    sourceAmount: remainingAmount,
    contributionRequired: false,
    skipContributionCollection: true,
    amountSource: "HISTORICAL_ENTRY",
    activeRuleVersion: group.activeRuleVersion || 1,
    createdAt: existingCycle?.createdAt || now(),
    updatedAt: now(),
  };
  const winner = {
    _id: winnerId,
    cycleId: cycleId || null,
    groupId: group._id,
    bhicNumber: bhishiNumber,
    memberId: winnerMemberId,
    winnerMemberId,
    winnerName: winnerMember.fullName,
    winnerBidAmount: remainingAmount,
    winnerPayoutAmount: receivedAmount,
    remainingAmount,
    selectedBy: userId,
    selectedAt: eventDateTime,
    completedAt,
    status: "SELECTED",
    historicalEntry: true,
    createdAt: now(),
  };

  const saved = await withTransaction(async (session) => {
    let savedCycle;
    if (existingCycle) {
      await database.collection("cycles").updateOne({ _id: existingCycle._id, status: "SCHEDULED" }, { $set: { ...cycle, winnerId, updatedAt: now() } }, { session });
      savedCycle = await database.collection("cycles").findOne({ _id: existingCycle._id }, { session });
      winner.cycleId = existingCycle._id;
    } else {
      const inserted = await database.collection("cycles").insertOne(cycle, { session });
      savedCycle = { ...cycle, _id: inserted.insertedId };
      winner.cycleId = inserted.insertedId;
    }
    await database.collection("winners").insertOne(winner, { session });
    await database.collection("settlements").insertOne({ _id: settlementId, cycleId: savedCycle._id, groupId: group._id, expectedAmount: receivedAmount, actualAmount: receivedAmount, method: "OFFLINE", settledAt: eventDateTime, status: "SETTLED", historicalEntry: true, createdBy: userId, createdAt: now(), updatedAt: now() }, { session });
    await database.collection("distributions").insertOne({ _id: distributionId, cycleId: savedCycle._id, groupId: group._id, sourceAmount: remainingAmount, status: "PUBLISHED", interestRate, totalDistributedAmount: distributedAmount, totalInterestAmount: interestAmount, totalPayableAmount: roundRupees(distributedAmount + interestAmount), undistributedAmount: 0, carryForwardAmount: 0, historicalEntry: true, ruleVersionId: group.activeRuleVersion || 1, createdBy: userId, createdAt: now(), updatedAt: now() }, { session });
    if (normalizedItems.length) {
      await database.collection("distribution_items").insertMany(normalizedItems.map(({ memberId, amount, interestRate: itemInterestRate, interestAmount: itemInterest, totalAmount: itemTotal }) => ({ distributionId, cycleId: savedCycle._id, memberId, amount, interestRate: itemInterestRate, interestAmount: itemInterest, totalAmount: itemTotal, status: "PAID", historicalEntry: true, createdAt: now(), updatedAt: now() })), { ordered: true, session });
    }
    const participants = activeMembers.map((member) => ({ cycleId: savedCycle._id, memberId: member._id, expectedContribution: 0, collectedAmount: 0, outstandingAmount: 0, collectionStatus: "PAID", eligibleForWinner: false, previousWinnerFlag: Boolean(member.wonCycleIds?.length), distributionStatus: "PAID", historicalEntry: true, createdAt: now(), updatedAt: now() }));
    if (participants.length) await database.collection("cycle_participants").insertMany(participants, { ordered: true, session });
    await database.collection("group_members").updateOne({ _id: winnerMemberId }, { $set: { allocationStatus: "ALLOCATED", updatedAt: now() }, $addToSet: { wonCycleIds: savedCycle._id } }, { session });
    await database.collection("audit_logs").insertOne({ actorType: "MANAGER", actorId: userId, action: "HISTORICAL_CYCLE_CREATED", entityType: "CYCLE", entityId: savedCycle._id, requestId, afterSummary: { bhishiNumber, eventDateTime, totalAmount, receivedAmount, remainingAmount, distributedAmount, interestAmount }, createdAt: now() }, { session });
    return { cycle: savedCycle, winner, settlementId, distributionId };
  });

  return toPublic({
    cycle: saved.cycle,
    winner: { ...saved.winner, memberName: winnerMember.fullName },
    settlementId: saved.settlementId,
    distribution: { distributionId: saved.distributionId, sourceAmount: remainingAmount, interestRate, totalDistributedAmount: distributedAmount, totalInterestAmount: interestAmount, totalPayableAmount: roundRupees(distributedAmount + interestAmount), remainingAmount },
  });
};

export const updateBhicGroup = async (groupId, body, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  if (["CLOSED"].includes(group.status)) throw new AppError("INVALID_STATE", "Closed groups cannot be updated", 409);
  const updates = {};
  for (const field of ["name", "description", "startTime", "timezone"]) if (body[field] !== undefined) updates[field] = requireString(body[field], field, { min: 1, max: field === "description" ? 1000 : 150 });
  if (body.controlledAmount !== undefined) updates.controlledAmount = moneyToRupees(body.controlledAmount, "controlledAmount");
  let requestedMemberLimit;
  if (body.memberLimit !== undefined) {
    requestedMemberLimit = Number(body.memberLimit);
    if (!Number.isInteger(requestedMemberLimit) || requestedMemberLimit < 1 || requestedMemberLimit > 1000) {
      throw new AppError("VALIDATION_ERROR", "memberLimit must be an integer between 1 and 1000", 400);
    }
    const activeMemberCount = await countActiveMembers(group._id);
    if (requestedMemberLimit < activeMemberCount) {
      throw new AppError("CONFLICT", `memberLimit cannot be less than the ${activeMemberCount} active group member(s)`, 409);
    }
    if (requestedMemberLimit !== group.memberLimit) {
      const cycles = await listCycles(group._id);
      const startedCycle = cycles.find((cycle) => cycle.status !== "SCHEDULED" && cycle.status !== "CANCELLED");
      if (startedCycle) {
        throw new AppError("INVALID_STATE", "Member count cannot be changed after a Bhishi cycle has started", 409);
      }
      const scheduledCycles = cycles.filter((cycle) => cycle.status === "SCHEDULED").sort((a, b) => a.bhicNumber - b.bhicNumber);
      const cancelledCycles = cycles.filter((cycle) => cycle.status === "CANCELLED").sort((a, b) => a.bhicNumber - b.bhicNumber);
      const expectedTotal = group.contributionAmount * requestedMemberLimit;

      if (requestedMemberLimit < scheduledCycles.length) {
        const cyclesToCancel = scheduledCycles.slice(requestedMemberLimit);
        await getDatabase().collection("cycles").updateMany(
          { _id: { $in: cyclesToCancel.map((cycle) => cycle._id) }, status: "SCHEDULED" },
          { $set: { status: "CANCELLED", cancelledAt: now(), cancellationReason: "GROUP_MEMBER_LIMIT_REDUCED", updatedAt: now() } },
        );
      }

      const retainedScheduledCount = Math.min(requestedMemberLimit, scheduledCycles.length);
      const cyclesToReactivate = requestedMemberLimit > retainedScheduledCount
        ? cancelledCycles.slice(0, requestedMemberLimit - retainedScheduledCount)
        : [];
      if (cyclesToReactivate.length) {
        await getDatabase().collection("cycles").updateMany(
          { _id: { $in: cyclesToReactivate.map((cycle) => cycle._id) }, status: "CANCELLED" },
          { $set: { status: "SCHEDULED", expectedTotal, totalCollected: 0, totalOutstanding: expectedTotal, updatedAt: now() }, $unset: { cancelledAt: "", cancellationReason: "" } },
        );
      }

      const activeScheduleCount = retainedScheduledCount + cyclesToReactivate.length;
      if (requestedMemberLimit > activeScheduleCount) {
        const maxCycleNumber = cycles.reduce((max, cycle) => Math.max(max, cycle.bhicNumber || 0), 0);
        await createCycles(buildCycles(group._id, { ...group, memberLimit: requestedMemberLimit }, requestedMemberLimit - activeScheduleCount, maxCycleNumber + 1));
      }
      await getDatabase().collection("cycles").updateMany(
        { groupId: group._id, status: "SCHEDULED" },
        { $set: { expectedTotal, totalOutstanding: expectedTotal, updatedAt: now() } },
      );
      updates.memberLimit = requestedMemberLimit;
      updates.totalBhicAmount = expectedTotal;
    }
  }
  if (body.rules !== undefined) {
    if (!body.rules || typeof body.rules !== "object" || Array.isArray(body.rules)) throw new AppError("VALIDATION_ERROR", "rules must be an object", 400);
    updates.activeRuleVersion = (group.activeRuleVersion || 1) + 1;
    await getDatabase().collection("group_rule_versions").insertOne({ groupId: group._id, version: updates.activeRuleVersion, ...body.rules, effectiveFrom: now(), createdBy: userId, createdAt: now() });
  }
  if (!Object.keys(updates).length) throw new AppError("VALIDATION_ERROR", "At least one editable field is required", 400);
  const updated = await updateGroup(group._id, updates);
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "GROUP_UPDATED", entityType: "GROUP", entityId: group._id, requestId, afterSummary: updates });
  return toPublic(updated.value || updated);
};

export const closeBhicGroup = async (groupId, reason, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  const unfinished = await getDatabase().collection("cycles").countDocuments({ groupId: group._id, status: { $nin: ["COMPLETED", "CANCELLED"] } });
  if (unfinished > 0 && !reason) throw new AppError("INVALID_STATE", "A closure reason is required while cycles remain unfinished", 409);
  const updated = await updateGroup(group._id, { status: "CLOSED", closedAt: now(), closureReason: reason || null });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "GROUP_CLOSED", entityType: "GROUP", entityId: group._id, requestId, reason });
  return toPublic(updated.value || updated);
};

export const addGroupMember = async (groupId, body, user, requestId) => {
  const group = await ensureGroup(groupId, user._id);
  const fullName = requireString(body.fullName, "fullName", { min: 2, max: 150 });
  const primaryContactNumber = normalizeMobileNumber(body.primaryContactNumber);
  const optionalContactNumber = body.optionalContactNumber ? normalizeMobileNumber(body.optionalContactNumber) : undefined;
  const address = requireString(body.address, "address", { min: 5, max: 1000 });
  const description = optionalString(body.description, "description", { max: 1000 });
  const photoUrl = optionalString(body.photoUrl, "photoUrl", { max: 2000 });
  const activeCount = await countActiveMembers(group._id);
  if (activeCount >= group.memberLimit) throw new AppError("CONFLICT", "Group member limit has been reached", 409);
  const duplicate = await getDatabase().collection("group_members").findOne({ groupId: group._id, normalizedPrimaryContact: primaryContactNumber, membershipStatus: { $ne: "REMOVED" } });
  if (duplicate) throw new AppError("DUPLICATE_MEMBER", "Member already exists in this group", 409);
  const member = { groupId: group._id, isManager: false, memberOrder: activeCount + 1, fullName, primaryContactNumber, normalizedPrimaryContact: primaryContactNumber, optionalContactNumber, address, description, photoUrl, membershipStatus: "ACTIVE", allocationStatus: "NOT_ALLOCATED", wonCycleIds: [], joinedAt: now(), createdAt: now(), updatedAt: now() };
  const result = await createMember(member);
  const memberId = result.insertedId;
  const message = await queueMemberInformation(group, { ...member, _id: memberId }, user);
  await writeAuditLog({ actorType: "MANAGER", actorId: user._id, action: "MEMBER_CREATED", entityType: "GROUP_MEMBER", entityId: memberId, requestId });
  return { member: toPublic({ ...member, _id: memberId }), message: toPublic(message) };
};

export const registerMember = async (body, userId, requestId) => {
  const fullName = requireString(body.fullName, "fullName", { min: 2, max: 150 });
  const primaryContactNumber = normalizeMobileNumber(body.primaryContactNumber);
  const optionalContactNumber = body.optionalContactNumber ? normalizeMobileNumber(body.optionalContactNumber) : undefined;
  const address = requireString(body.address, "address", { min: 5, max: 1000 });
  const description = optionalString(body.description, "description", { max: 1000 });

  const normalizedPrimaryContact = primaryContactNumber;
  const duplicate = await getDatabase().collection("group_members").findOne({ normalizedPrimaryContact });
  if (duplicate) throw new AppError("DUPLICATE_MEMBER", "Member with this mobile number already exists", 409);

  const member = {
    groupId: null,
    isManager: false,
    memberOrder: null,
    fullName,
    primaryContactNumber,
    normalizedPrimaryContact,
    optionalContactNumber,
    address,
    description,
    membershipStatus: "ACTIVE",
    allocationStatus: "NOT_ALLOCATED",
    wonCycleIds: [],
    joinedAt: now(),
    createdAt: now(),
    updatedAt: now(),
  };
  const result = await createMember(member);
  const memberId = result.insertedId;
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "MEMBER_REGISTERED", entityType: "GROUP_MEMBER", entityId: memberId, requestId });
  return { member: toPublic({ ...member, _id: memberId }) };
};

const queueMemberInformation = async (group, member, user) => {
  const result = await createWhatsAppMessage({ memberId: member._id, groupId: group._id, messageType: "GROUP_INFORMATION", templateId: "group-information", recipientNumber: member.primaryContactNumber, status: "QUEUED", attemptCount: 0, queuedAt: now(), content: { groupName: group.name, managerName: user.managerName, contributionAmount: roundRupees(group.contributionAmount), startDate: group.startDate, startTime: group.startTime, rules: group.rules } });
  return { ...result, _id: result.insertedId };
};

export const resendMemberInformation = async (groupId, memberId, user, requestId) => {
  const group = await ensureGroup(groupId, user._id);
  const member = await findMember(toObjectId(memberId, "memberId"), group._id);
  if (!member) throw new AppError("NOT_FOUND", "Member not found", 404);
  const message = await queueMemberInformation(group, member, user);
  await writeAuditLog({ actorType: "MANAGER", actorId: user._id, action: "MEMBER_WHATSAPP_RESENT", entityType: "GROUP_MEMBER", entityId: member._id, requestId });
  return toPublic(message);
};

export const getGroupMembers = async (groupId, query, userId) => {
  const group = await ensureGroup(groupId, userId);
  const limit = page(query.limit, 50, 100);
  const pageNumber = page(query.page, 1, 1000000);
  const filter = query.status ? { membershipStatus: String(query.status).toUpperCase() } : {};
  if (query.search) {
    const search = String(query.search).trim();
    if (search) filter.$or = [
      { fullName: { $regex: search, $options: "i" } },
      { primaryContactNumber: { $regex: search, $options: "i" } },
      { normalizedPrimaryContact: { $regex: search, $options: "i" } },
    ];
  }
  const [items, total, cycles, winners] = await Promise.all([
    listMembers(group._id, filter, (pageNumber - 1) * limit, limit),
    countMembers(group._id, filter),
    listCycles(group._id),
    listWinners(group._id),
  ]);
  let collectionByMember = new Map();
  if (query.cycleId) {
    const cycle = await ensureCycle(query.cycleId, userId);
    if (cycle.groupId.toString() !== group._id.toString()) throw new AppError("VALIDATION_ERROR", "cycleId does not belong to this group", 400);
    await ensureActiveCycleParticipants(cycle, userId);
    const state = await reconcileCollectionState(cycle);
    collectionByMember = new Map(state.participants.map((item) => [item.memberId.toString(), item]));
  }
  const cycleNumbers = new Map(cycles.map((cycle) => [cycle._id.toString(), cycle.bhicNumber]));
  const winnerByMember = new Map();
  for (const winner of winners) {
    const memberKey = winner.memberId.toString();
    if (!winnerByMember.has(memberKey)) {
      winnerByMember.set(memberKey, {
        winnerBhishiNumber: cycleNumbers.get(winner.cycleId?.toString()) || null,
        winnerCycleId: winner.cycleId,
        winnerId: winner._id,
      });
    }
  }
  const responseItems = items.map((member) => {
    const winner = winnerByMember.get(member._id.toString());
    const collection = collectionByMember.get(member._id.toString());
    return {
      ...member,
      membershipStatus: member.membershipStatus,
      status: winner ? "WINNER" : member.membershipStatus,
      displayStatus: winner ? "WINNER" : member.membershipStatus,
      isWinner: Boolean(winner),
      ...(winner || {}),
      ...(collection ? {
        collectionStatus: collection.collectionStatus,
        regularCollectedAmount: collection.regularCollectedAmount,
        collectedAmount: collection.collectedAmount,
        outstandingAmount: collection.outstandingAmount,
      } : {}),
    };
  });
  return { items: toPublic(responseItems), total, page: pageNumber, pageSize: limit, hasNextPage: pageNumber * limit < total };
};

export const getGroupMember = async (groupId, memberId, userId) => {
  const group = await ensureGroup(groupId, userId);
  const member = await findMember(toObjectId(memberId, "memberId"), group._id);
  if (!member) throw new AppError("NOT_FOUND", "Member not found", 404);
  const [collections, cycles, winners, distributionItems] = await Promise.all([
    getDatabase().collection("cash_collections").find({ memberId: member._id, status: { $ne: "CORRECTED" } }).sort({ collectedAt: -1 }).toArray(),
    listCycles(group._id),
    getDatabase().collection("winners").find({ groupId: group._id, memberId: member._id, status: { $ne: "CORRECTED" } }).sort({ selectedAt: -1 }).toArray(),
    getDatabase().collection("distribution_items").find({ memberId: member._id, status: { $ne: "CORRECTED" } }).toArray(),
  ]);
  const collectedTotal = collections.reduce((sum, item) => sum + item.amount, 0);
  const receivedTotal = distributionItems.reduce((sum, item) => sum + distributionItemPayableAmount(item), 0);
  const latestWinner = winners[0] || null;
  const cycleHistory = cycles.map((cycle) => ({
    cycleId: cycle._id,
    bhicNumber: cycle.bhicNumber,
    status: cycle.status,
    scheduledStart: cycle.scheduledStart,
    collections: collections.filter((item) => item.cycleId.toString() === cycle._id.toString()).reduce((sum, item) => sum + item.amount, 0),
    winner: winners.find((winner) => winner.cycleId.toString() === cycle._id.toString()) || null,
  }));
  return toPublic({
    ...member,
    membershipStatus: member.membershipStatus,
    status: latestWinner ? "WINNER" : member.membershipStatus,
    displayStatus: latestWinner ? "WINNER" : member.membershipStatus,
    isWinner: Boolean(latestWinner),
    ...(latestWinner ? { winnerBhishiNumber: cycleHistory.find((cycle) => cycle.winner?._id?.toString() === latestWinner._id.toString())?.bhicNumber || null } : {}),
    collectionSummary: { total: collectedTotal, count: collections.length, totalCollected: collectedTotal },
    receivedSummary: { total: receivedTotal, count: distributionItems.length },
    winnerHistory: winners,
    cycleHistory,
  });
};

export const updateGroupMember = async (groupId, memberId, body, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  const member = await findMember(toObjectId(memberId, "memberId"), group._id);
  if (!member) throw new AppError("NOT_FOUND", "Member not found", 404);
  const updates = {};
  if (body.fullName !== undefined) updates.fullName = requireString(body.fullName, "fullName", { min: 2, max: 150 });
  if (body.primaryContactNumber !== undefined) { updates.primaryContactNumber = normalizeMobileNumber(body.primaryContactNumber); updates.normalizedPrimaryContact = updates.primaryContactNumber; }
  if (body.optionalContactNumber !== undefined) updates.optionalContactNumber = body.optionalContactNumber ? normalizeMobileNumber(body.optionalContactNumber) : null;
  if (body.address !== undefined) updates.address = requireString(body.address, "address", { min: 5, max: 1000 });
  if (body.description !== undefined) updates.description = optionalString(body.description, "description", { max: 1000 });
  if (body.photoUrl !== undefined) updates.photoUrl = optionalString(body.photoUrl, "photoUrl", { max: 2000 });
  if (!Object.keys(updates).length) throw new AppError("VALIDATION_ERROR", "No editable fields provided", 400);
  const updated = await updateMember(member._id, updates);
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "MEMBER_UPDATED", entityType: "GROUP_MEMBER", entityId: member._id, requestId, afterSummary: updates });
  return toPublic(updated.value || updated);
};

export const removeGroupMember = async (groupId, memberId, reason, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  const member = await findMember(toObjectId(memberId, "memberId"), group._id);
  if (!member) throw new AppError("NOT_FOUND", "Member not found", 404);
  const financialRecords = await getDatabase().collection("cash_collections").countDocuments({ memberId: member._id });
  const updates = { membershipStatus: financialRecords ? "INACTIVE" : "REMOVED", removedAt: now(), removalReason: reason || null };
  const updated = await updateMember(member._id, updates);
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "MEMBER_REMOVED", entityType: "GROUP_MEMBER", entityId: member._id, requestId, reason, afterSummary: updates });
  return toPublic(updated.value || updated);
};

const buildCompletedCycleHistory = async (group, cycles) => {
  const history = await Promise.all(sortCompletedCycleHistory(cycles)
    .map(async (cycle) => {
      const [winner, distribution] = await Promise.all([
        findWinner(cycle._id),
        findDistribution(cycle._id),
      ]);
      const distributionItems = distribution ? await listDistributionItems(distribution._id) : [];
      const calculatedInterestAmount = roundRupees(distributionItems.reduce((sum, item) => sum + Number(item.interestAmount || 0), 0));
      const calculatedPayableAmount = roundRupees(distributionItems.reduce((sum, item) => sum + distributionItemPayableAmount(item), 0));
      const winnerMemberId = winner?.memberId || winner?.winnerMemberId || cycle.winnerMemberId || null;
      const winnerMember = winnerMemberId ? await findMember(winnerMemberId, group._id) : null;
      return {
        cycleId: cycle._id,
        groupId: group._id,
        bhicNumber: cycle.bhicNumber,
        status: cycle.status,
        scheduledStart: cycle.scheduledStart,
        completedAt: cycle.completedAt || winner?.completedAt || null,
        winnerMemberId,
        winnerName: winnerMember?.fullName || winner?.winnerName || null,
        winnerBidAmount: cycle.winnerBidAmount ?? winner?.winnerBidAmount ?? null,
        winnerPayoutAmount: cycle.winnerPayoutAmount ?? winner?.winnerPayoutAmount ?? null,
        sourceAmount: distribution?.sourceAmount ?? cycle.sourceAmount ?? cycle.remainingAmount ?? 0,
        totalDistributedAmount: distribution?.totalDistributedAmount ?? 0,
        totalInterestAmount: calculatedInterestAmount,
        totalPayableAmount: calculatedPayableAmount,
        distributionStatus: distribution?.status || "NOT_CREATED",
      };
    }));
  return history.sort((a, b) => (a.bhicNumber || 0) - (b.bhicNumber || 0));
};

export const getGroupCycles = async (groupId, userId, query = {}) => {
  const group = await ensureGroup(groupId, userId);
  const cycles = await listCycles(group._id);
  if (String(query.status || "").toUpperCase() === "COMPLETED") return toPublic(await buildCompletedCycleHistory(group, cycles));
  return toPublic(cycles);
};

export const getBhicHistory = async (groupId, userId) => {
  const group = await ensureGroup(groupId, userId);
  return toPublic(await buildCompletedCycleHistory(group, await listCycles(group._id)));
};

export const generateGroupSchedule = async (groupId, userId, requestId) => {
  const group = await ensureGroup(groupId, userId);
  const existing = await listCycles(group._id);
  const remaining = group.memberLimit - existing.length;
  if (remaining > 0) await createCycles(buildCycles(group._id, group, remaining, existing.length + 1));
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "SCHEDULE_GENERATED", entityType: "GROUP", entityId: group._id, requestId });
  return toPublic(await listCycles(group._id));
};

const getDistributionRecovery = async (cycleId) => {
  const distribution = await findDistribution(cycleId);
  if (!distribution || distribution.status !== "PUBLISHED") return null;
  const items = await listDistributionItems(distribution._id);
  const memberAmounts = new Map();
  let totalPayableAmount = 0;
  for (const item of items) {
    const amount = distributionItemPayableAmount(item);
    if (amount <= 0) continue;
    memberAmounts.set(item.memberId.toString(), amount);
    totalPayableAmount += amount;
  }
  if (totalPayableAmount <= 0) return null;
  return { memberAmounts, totalPayableAmount: roundRupees(totalPayableAmount) };
};

// The amount available for the organizer's next decision contains both the
// current cycle balance and the previous cycle balance that was recovered
// through distribution collections. Interest is part of that recovered
// balance and must not be dropped from the decision amount.
const getCycleRemainingSummary = async (cycle) => {
  const database = getDatabase();
  const previousCycle = cycle.previousCycleId
    ? await database.collection("cycles").findOne({ _id: cycle.previousCycleId })
    : await database.collection("cycles").findOne({ groupId: cycle.groupId, bhicNumber: (cycle.bhicNumber || 1) - 1 });
  const previousDistribution = previousCycle ? await findDistribution(previousCycle._id) : null;
  const previousItems = previousDistribution ? await listDistributionItems(previousDistribution._id) : [];
  const calculatedInterest = previousItems.reduce((sum, item) => sum + Number(item.interestAmount || 0), 0);
  const previousInterestAmount = roundRupees(calculatedInterest || previousDistribution?.totalInterestAmount || 0);
  const lastRemainingAmount = roundRupees(
    previousCycle?.remainingAmount
      ?? previousCycle?.undistributedAmount
      ?? previousDistribution?.sourceAmount
      ?? 0,
  );
  const lastRemainingAmountWithInterest = roundRupees(lastRemainingAmount + previousInterestAmount);
  const currentCycleRemainingAmount = roundRupees(cycle.remainingAmount ?? cycle.openingRemainingAmount ?? 0);
  return {
    currentCycleRemainingAmount,
    lastRemainingAmount,
    lastInterestAmount: previousInterestAmount,
    lastRemainingAmountWithInterest,
    totalRemainingAmount: roundRupees(currentCycleRemainingAmount + lastRemainingAmountWithInterest),
  };
};

// The dashboard is also the resume point after an app restart.  Keep this
// derived from persisted cycle state so the client never has to guess which
// screen should be opened next.
const getWorkflowState = (cycles) => {
  const ordered = [...cycles].sort((a, b) => (a.bhicNumber || 0) - (b.bhicNumber || 0));
  const pending = ordered.find((cycle) => {
    if (cycle.status === "DISTRIBUTION_PENDING") return true;
    if (cycle.status === "DISTRIBUTION_PUBLISHED") return true;
    if (cycle.status === "READY_FOR_WINNER_SELECTION") return true;
    if (cycle.status === "COLLECTING_CONTRIBUTIONS") return true;
    return false;
  });
  if (!pending) return null;

  let actionRequired = "COLLECT_CONTRIBUTIONS";
  if (pending.status === "DISTRIBUTION_PENDING") {
    actionRequired = pending.completionDecision === "DISTRIBUTE_REMAINING"
      ? "DISTRIBUTE_REMAINING"
      : "COMPLETE_CYCLE_DECISION";
  } else if (pending.status === "DISTRIBUTION_PUBLISHED") {
    actionRequired = "FINALIZE_CYCLE";
  } else if (pending.status === "READY_FOR_WINNER_SELECTION") {
    actionRequired = "SELECT_WINNER";
  }

  const pendingCycle = {
    cycleId: pending._id,
    bhicNumber: pending.bhicNumber,
    status: pending.status,
    remainingAmount: roundRupees(pending.remainingAmount ?? pending.openingRemainingAmount ?? 0),
    completionDecision: pending.completionDecision || null,
  };
  return {
    // pendingAction/pendingCycle are the public resume contract. Keep the
    // legacy flat fields for clients that already consume actionRequired.
    pendingAction: actionRequired,
    pendingCycle,
    resumeWorkflow: true,
    actionRequired,
    ...pendingCycle,
  };
};

const createOrUpdateCycleParticipants = async (cycle, members, group, recoveryAmounts = new Map()) => {
  const existingParticipants = await listParticipants(cycle._id);
  const records = members.map((member) => {
    const recoveryAmount = recoveryAmounts?.get(member._id.toString()) || 0;
    const expectedContribution = recoveryAmounts === null
      ? 0
      : roundRupees(group.contributionAmount + recoveryAmount);
    return {
      cycleId: cycle._id,
      memberId: member._id,
      expectedContribution,
      regularContributionAmount: recoveryAmounts === null ? 0 : group.contributionAmount,
      distributionRecoveryAmount: recoveryAmount,
      regularCollectedAmount: 0,
      distributionCollectedAmount: 0,
      collectedAmount: 0,
      outstandingAmount: expectedContribution,
      collectionStatus: expectedContribution === 0 ? "PAID" : "UNPAID",
      eligibleForWinner: true,
      previousWinnerFlag: Boolean(member.wonCycleIds?.length),
      distributionStatus: recoveryAmounts === null || recoveryAmount === 0 ? "NOT_REQUIRED" : "PENDING",
      createdAt: now(),
      updatedAt: now(),
    };
  });
  if (!existingParticipants.length) {
    if (records.length) await createParticipants(records);
    return records;
  }
  const existingByMember = new Map(existingParticipants.map((item) => [item.memberId.toString(), item]));
  for (const record of records) {
    const existing = existingByMember.get(record.memberId.toString());
    const collectedAmount = Number(existing?.collectedAmount ?? 0);
    const regularCollectedAmount = Number(existing?.regularCollectedAmount ?? 0);
    const distributionCollectedAmount = Number(existing?.distributionCollectedAmount ?? 0);
    const outstandingAmount = Math.max(record.expectedContribution - collectedAmount, 0);
    await updateParticipant(cycle._id, record.memberId, {
      expectedContribution: record.expectedContribution,
      regularContributionAmount: record.regularContributionAmount,
      distributionRecoveryAmount: record.distributionRecoveryAmount,
      regularCollectedAmount,
      distributionCollectedAmount,
      collectedAmount,
      outstandingAmount,
      collectionStatus: outstandingAmount === 0 ? "PAID" : collectedAmount > 0 ? "PARTIAL" : "UNPAID",
      distributionStatus: record.distributionRecoveryAmount > 0
        ? (distributionCollectedAmount >= record.distributionRecoveryAmount ? "PAID" : "PENDING")
        : "NOT_REQUIRED",
      eligibleForWinner: record.eligibleForWinner,
      previousWinnerFlag: record.previousWinnerFlag,
    });
  }
  return records;
};

export const startBhicCycle = async (cycleId, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  if (cycle.status !== "SCHEDULED") return toPublic(cycle);

  // Allow immediate start when previous cycle was completed with START_NEXT_CYCLE
  const previousCycle = await getDatabase().collection("cycles").findOne({
    groupId: cycle.groupId,
    bhicNumber: cycle.bhicNumber - 1,
  });
  const previousCycleCompleted = Boolean(
    previousCycle
    && previousCycle.status === "COMPLETED"
  );
  const canStartImmediately = Boolean(
    previousCycleCompleted
    && ["START_NEXT_CYCLE", "HISTORICAL_ENTRY"].includes(previousCycle.completionDecision),
  );

  // A scheduled date is not a completion decision.  This guard prevents a
  // pre-generated schedule from bypassing the previous cycle's workflow when
  // the manager closes or skips the app.
  if (cycle.bhicNumber > 1 && !previousCycleCompleted) {
    throw new AppError("PREVIOUS_CYCLE_INCOMPLETE", "Complete the previous Bhishi cycle decision before starting this cycle", 409);
  }
  if (!canStartImmediately && cycle.scheduledStart > now()) throw new AppError("INVALID_STATE", "Cycle cannot start before its scheduled time", 409);
  const group = await ensureGroup(cycle.groupId, userId);
  const members = await listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, group.memberLimit);
  if (!members.length) throw new AppError("INVALID_STATE", "At least one active member is required", 409);

  const openingRemainingAmount = roundRupees(
    cycle.openingRemainingAmount ?? cycle.remainingAmount ?? cycle.carryForwardAmount ?? 0,
  );

  // Published distribution amounts are recovered member-by-member in the
  // next cycle. This must be loaded before participants are created.
  const previousDistributionRecovery = previousCycle
    ? await getDistributionRecovery(previousCycle._id)
    : null;
  const hasRecoveryCollection = Boolean(previousDistributionRecovery);
  // Every newly started Bhishi still collects the regular contribution based
  // on the original Bhishi amount. A carried remaining amount is a separate
  // winner/distribution balance and must not replace the contribution total.
  const skipContributionCollection = false;

  if (skipContributionCollection && !hasRecoveryCollection) {
    // No contributions required: skip member limit check and collection creation
    const existingParticipants = await listParticipants(cycle._id);
    if (!existingParticipants.length) {
      const participants = members.map((member) => ({
        cycleId: cycle._id,
        memberId: member._id,
        expectedContribution: 0,
        regularContributionAmount: 0,
        distributionRecoveryAmount: 0,
        regularCollectedAmount: 0,
        distributionCollectedAmount: 0,
        collectedAmount: 0,
        outstandingAmount: 0,
        collectionStatus: "PAID",
        eligibleForWinner: true,
        previousWinnerFlag: Boolean(member.wonCycleIds?.length),
        distributionStatus: "PENDING",
        createdAt: now(),
        updatedAt: now(),
      }));
      await createParticipants(participants);
    }
    const updated = await updateCycle(cycle._id, { status: "READY_FOR_WINNER_SELECTION", actualStart: now(), baseTotalAmount: group.totalBhicAmount, openingRemainingAmount, expectedTotal: cycle.sourceAmount || group.totalBhicAmount, totalCollected: 0, totalOutstanding: 0 });
    await updateGroup(group._id, { currentCycleNumber: cycle.bhicNumber });
    await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CYCLE_STARTED", entityType: "CYCLE", entityId: cycle._id, requestId });
    return toPublic(updated.value || updated);
  }

  if (members.length !== group.memberLimit) {
    throw new AppError("INVALID_STATE", `Add all ${group.memberLimit - members.length} remaining member(s) before starting BHIC`, 409);
  }
  const existingParticipants = await listParticipants(cycle._id);
  await createOrUpdateCycleParticipants(cycle, members, group, previousDistributionRecovery?.memberAmounts || new Map());
  const recoveryTotal = previousDistributionRecovery?.totalPayableAmount || 0;
  const expectedTotal = roundRupees(group.contributionAmount * members.length + recoveryTotal);
  const cycleUpdates = {
    status: "COLLECTING_CONTRIBUTIONS",
    actualStart: now(),
    baseTotalAmount: group.totalBhicAmount,
    openingRemainingAmount,
    expectedTotal,
    totalOutstanding: expectedTotal,
  };
  if (!existingParticipants.length) {
    cycleUpdates.totalCollected = 0;
  }
  const updated = await updateCycle(cycle._id, cycleUpdates);
  await updateGroup(group._id, { currentCycleNumber: cycle.bhicNumber });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CYCLE_STARTED", entityType: "CYCLE", entityId: cycle._id, requestId });
  const reconciled = await reconcileCollectionState(updated.value || updated);
  return toPublic(reconciled.cycle);
};

const reconcileCollectionState = async (cycle, session) => {
  const database = getDatabase();
  const [rawParticipants, postedCollections] = await Promise.all([
    database.collection("cycle_participants").find(
    { cycleId: cycle._id },
    session ? { session } : undefined,
    ).toArray(),
    database.collection("cash_collections").find(
      { cycleId: cycle._id, status: "POSTED" },
      session ? { session } : undefined,
    ).toArray(),
  ]);

  // cash_collections is the source of truth. Participant totals are a
  // denormalized read model and may be stale after a retry, correction, or
  // process/app restart. Rebuild only members that have ledger entries so
  // legacy cycles that predate the ledger are not erased.
  const ledgerTotals = new Map();
  for (const item of postedCollections) {
    const key = item.memberId.toString();
    const totals = ledgerTotals.get(key) || { regular: 0, recovery: 0 };
    if (item.collectionPhase === "DISTRIBUTION_RECOVERY") totals.recovery += Number(item.amount) || 0;
    else totals.regular += Number(item.amount) || 0;
    ledgerTotals.set(key, totals);
  }
  const participantsFromLedger = rawParticipants.map((participant) => {
    const totals = ledgerTotals.get(participant.memberId.toString());
    if (!totals) return participant;
    return {
      ...participant,
      regularCollectedAmount: collectionNumber(totals.regular),
      distributionCollectedAmount: collectionNumber(totals.recovery),
      collectedAmount: collectionNumber(totals.regular + totals.recovery),
    };
  });
  const summary = summarizeParticipantCollections(participantsFromLedger, cycle.expectedTotal);
  for (const participant of summary.participants) {
    await database.collection("cycle_participants").updateOne(
      { _id: participant._id },
      {
        $set: {
          expectedContribution: participant.expectedContribution,
          regularCollectedAmount: participant.regularCollectedAmount,
          distributionCollectedAmount: participant.distributionCollectedAmount,
          collectedAmount: participant.collectedAmount,
          outstandingAmount: participant.outstandingAmount,
          collectionStatus: participant.collectionStatus,
          distributionStatus: participant.distributionStatus,
          updatedAt: now(),
        },
      },
      session ? { session } : undefined,
    );
  }
  const nextStatus = ["COLLECTING_CONTRIBUTIONS", "READY_FOR_WINNER_SELECTION"].includes(cycle.status)
    ? (isCollectionComplete(summary) ? "READY_FOR_WINNER_SELECTION" : "COLLECTING_CONTRIBUTIONS")
    : cycle.status;
  const updated = await database.collection("cycles").findOneAndUpdate(
    { _id: cycle._id },
    {
      $set: {
        expectedTotal: summary.expectedTotal,
        totalCollected: summary.totalCollected,
        totalOutstanding: summary.totalOutstanding,
        status: nextStatus,
        updatedAt: now(),
      },
    },
    { returnDocument: "after", ...(session ? { session } : {}) },
  );
  return { cycle: updated.value || updated, ...summary };
};

const rebuildParticipantsFromCollections = async (cycle) => {
  const database = getDatabase();
  const [participants, collections] = await Promise.all([
    database.collection("cycle_participants").find({ cycleId: cycle._id }).toArray(),
    database.collection("cash_collections").find({ cycleId: cycle._id, status: "POSTED" }).toArray(),
  ]);
  const totals = new Map();
  for (const item of collections) {
    const key = item.memberId.toString();
    const current = totals.get(key) || { regular: 0, recovery: 0 };
    if (item.collectionPhase === "DISTRIBUTION_RECOVERY") current.recovery += Number(item.amount) || 0;
    else current.regular += Number(item.amount) || 0;
    totals.set(key, current);
  }
  for (const participant of participants) {
    const amounts = totals.get(participant.memberId.toString()) || { regular: 0, recovery: 0 };
    await updateParticipant(cycle._id, participant.memberId, {
      regularCollectedAmount: collectionNumber(amounts.regular),
      distributionCollectedAmount: collectionNumber(amounts.recovery),
      collectedAmount: collectionNumber(amounts.regular + amounts.recovery),
    });
  }
  return reconcileCollectionState(cycle);
};

const ensureActiveCycleParticipants = async (cycle, userId) => {
  const group = await ensureGroup(cycle.groupId, userId);
  const members = await listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, group.memberLimit);
  const existing = await listParticipants(cycle._id);
  const existingIds = new Set(existing.map((item) => item.memberId.toString()));
  const missing = members.filter((member) => !existingIds.has(member._id.toString()));
  if (missing.length) {
    await createParticipants(missing.map((member) => ({
      cycleId: cycle._id,
      memberId: member._id,
      expectedContribution: collectionNumber(group.contributionAmount),
      regularContributionAmount: collectionNumber(group.contributionAmount),
      distributionRecoveryAmount: 0,
      regularCollectedAmount: 0,
      distributionCollectedAmount: 0,
      collectedAmount: 0,
      outstandingAmount: collectionNumber(group.contributionAmount),
      collectionStatus: "UNPAID",
      distributionStatus: "NOT_REQUIRED",
      eligibleForWinner: true,
      previousWinnerFlag: Boolean(member.wonCycleIds?.length),
      createdAt: now(),
      updatedAt: now(),
    })));
  }
};

export const getCycle = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  await ensureActiveCycleParticipants(cycle, userId);
  const state = await reconcileCollectionState(cycle);
  const remainingSummary = await getCycleRemainingSummary(state.cycle);
  return toPublic({ ...state.cycle, ...remainingSummary, collectionSummary: state });
};

export const getParticipants = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  await ensureActiveCycleParticipants(cycle, userId);
  const state = await reconcileCollectionState(cycle);
  return toPublic(state.participants);
};

export const recordCashCollection = async (cycleId, body, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  if (!["COLLECTING_CONTRIBUTIONS", "READY_FOR_WINNER_SELECTION"].includes(cycle.status)) throw new AppError("INVALID_STATE", "Collections are not open for this cycle", 409);
  const memberId = toObjectId(body.memberId, "memberId");
  const participant = await findParticipant(cycle._id, memberId);
  if (!participant) throw new AppError("NOT_FOUND", "Member is not a participant in this cycle", 404);
  const amount = moneyToRupees(body.amount, "amount");
  if (!amount) throw new AppError("VALIDATION_ERROR", "amount must be greater than zero", 400);
  const method = body.method || "CASH";
  if (!["CASH", "OFFLINE"].includes(method)) throw new AppError("VALIDATION_ERROR", "method must be CASH or OFFLINE", 400);
  const collectedAt = body.collectedAt ? parseDate(body.collectedAt, "collectedAt") : now();
  const collectionPhase = body.collectionPhase || null;
  const idempotencyKey = optionalString(body.idempotencyKey || body.clientRequestId, "idempotencyKey", { max: 150 });
  const database = getDatabase();
  const result = await withTransaction(async (session) => {
    const currentCycle = await database.collection("cycles").findOne({ _id: cycle._id }, { session });
    const currentParticipant = await database.collection("cycle_participants").findOne({ cycleId: cycle._id, memberId }, { session });
    if (!currentCycle || !currentParticipant) throw new AppError("NOT_FOUND", "Member is not a participant in this cycle", 404);
    const normalized = normalizeParticipantCollection(currentParticipant);
    const regularExpected = collectionNumber(currentParticipant.regularContributionAmount ?? currentParticipant.expectedContribution);
    const regularOutstanding = Math.max(regularExpected - normalized.regularCollectedAmount, 0);
    const recoveryExpected = collectionNumber(currentParticipant.distributionRecoveryAmount ?? 0);
    const recoveryOutstanding = Math.max(recoveryExpected - normalized.distributionCollectedAmount, 0);
    const expectedPhase = regularOutstanding > 0 ? "REGULAR_CONTRIBUTION" : "DISTRIBUTION_RECOVERY";
    const phaseDuplicate = idempotencyKey
      ? await database.collection("cash_collections").findOne({ cycleId: cycle._id, memberId, ...(collectionPhase ? { collectionPhase } : {}), idempotencyKey, status: "POSTED" }, { session })
      : await database.collection("cash_collections").findOne({ cycleId: cycle._id, memberId, ...(collectionPhase ? { collectionPhase } : {}), amount, status: "POSTED" }, { session });
    if (phaseDuplicate) {
      const state = await reconcileCollectionState(currentCycle, session);
      return { item: phaseDuplicate, state, duplicate: true };
    }
    if (collectionPhase && collectionPhase !== expectedPhase) throw new AppError("INVALID_COLLECTION_PHASE", `Collection phase must be ${expectedPhase}`, 409);
    if (!regularOutstanding && !recoveryOutstanding) throw new AppError("ALREADY_PAID", "This member has no outstanding collection", 409);
    const phaseOutstanding = expectedPhase === "REGULAR_CONTRIBUTION" ? regularOutstanding : recoveryOutstanding;
    if (amount > phaseOutstanding) throw new AppError("AMOUNT_MISMATCH", `Collection cannot exceed the outstanding amount of ${phaseOutstanding}`, 400);

    const item = {
      cycleId: currentCycle._id,
      groupId: currentCycle.groupId,
      memberId,
      amount,
      collectionPhase: expectedPhase,
      idempotencyKey: idempotencyKey || undefined,
      method,
      collectedAt,
      collectedBy: userId,
      reference: optionalString(body.reference, "reference", { max: 150 }),
      note: optionalString(body.note, "note", { max: 1000 }),
      status: "POSTED",
      createdAt: now(),
      updatedAt: now(),
    };
    const inserted = await database.collection("cash_collections").insertOne(item, { session });
    const regularCollectedAmount = normalized.regularCollectedAmount + (expectedPhase === "REGULAR_CONTRIBUTION" ? amount : 0);
    const distributionCollectedAmount = normalized.distributionCollectedAmount + (expectedPhase === "DISTRIBUTION_RECOVERY" ? amount : 0);
    await database.collection("cycle_participants").updateOne(
      { _id: currentParticipant._id },
      { $set: { regularCollectedAmount, distributionCollectedAmount, collectedAmount: regularCollectedAmount + distributionCollectedAmount, updatedAt: now() } },
      { session },
    );
    const state = await reconcileCollectionState(currentCycle, session);
    return { item: { ...item, _id: inserted.insertedId }, state, duplicate: false };
  });
  if (!result.duplicate) await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CASH_COLLECTION_RECORDED", entityType: "CASH_COLLECTION", entityId: result.item._id, requestId });
  return toPublic({ ...result.item, duplicate: result.duplicate, cycleSummary: result.state });
};

export const getCollections = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  const [items, state] = await Promise.all([listCollections(cycle._id), reconcileCollectionState(cycle)]);
  return toPublic({ items, totals: { expected: state.expectedTotal, collected: state.totalCollected, outstanding: state.totalOutstanding } });
};
export const getCollectionSummary = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  await ensureActiveCycleParticipants(cycle, userId);
  const state = await reconcileCollectionState(cycle);
  const nextAction = state.totalOutstanding === 0
    ? "SELECT_WINNER"
    : "COLLECT_CONTRIBUTIONS";
  return toPublic({
    expectedTotal: state.expectedTotal,
    totalCollected: state.totalCollected,
    totalOutstanding: state.totalOutstanding,
    collectedTotal: state.totalCollected,
    outstandingTotal: state.totalOutstanding,
    totalMembers: state.totalMembers,
    paidMemberCount: state.paidMemberCount,
    pendingMemberCount: state.pendingMemberCount,
    partialMemberCount: state.partialMemberCount,
    unpaidMemberCount: state.unpaidMemberCount,
    collectionStatus: state.totalOutstanding === 0 ? "COMPLETE" : "PENDING",
    nextAction,
    // Explicit phase totals prevent the Flutter UI from inferring state from
    // the previous screen or from local checkbox state after an app restart.
    regularOutstandingTotal: state.participants.reduce((sum, item) => sum + item.regularOutstanding, 0),
    distributionRecoveryOutstandingTotal: state.participants.reduce((sum, item) => sum + item.distributionOutstanding, 0),
  });
};

export const correctCashCollection = async (cycleId, collectionId, reason, userId, requestId) => {
  if (!reason || reason.trim().length < 5) throw new AppError("VALIDATION_ERROR", "A correction reason of at least 5 characters is required", 400);
  const cycle = await ensureCycle(cycleId, userId);
  const item = await findCollection(toObjectId(collectionId, "collectionId"), cycle._id);
  if (!item) throw new AppError("NOT_FOUND", "Collection not found", 404);
  const updated = await correctCollection(item._id, cycle._id, { status: "CORRECTED", correctionReason: reason.trim(), correctedBy: userId, correctedAt: now() });
  await rebuildParticipantsFromCollections(cycle);
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CASH_COLLECTION_CORRECTED", entityType: "CASH_COLLECTION", entityId: item._id, requestId, reason });
  return toPublic(updated.value || updated);
};

export const eligibleWinners = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  await ensureActiveCycleParticipants(cycle, userId);
  const state = await reconcileCollectionState(cycle);
  const participants = state.participants;
  const skipContributionCollection = Boolean(cycle.skipContributionCollection);
  const eligibleParticipants = participants.filter(
    (item) => item.eligibleForWinner && !item.previousWinnerFlag && (skipContributionCollection || item.collectionStatus === "PAID")
  );
  const members = await Promise.all(eligibleParticipants.map((item) => findMember(item.memberId, cycle.groupId)));
  const eligible = [];
  for (const member of members) if (member && !(await hasMemberWon(cycle.groupId, member._id))) eligible.push(member);
  return toPublic(eligible);
};

export const saveWinner = async (cycleId, body, userId, requestId) => {
  let cycle = await ensureCycle(cycleId, userId);
  await ensureActiveCycleParticipants(cycle, userId);
  const collectionState = await reconcileCollectionState(cycle);
  cycle = collectionState.cycle;
  if (cycle.status !== "READY_FOR_WINNER_SELECTION") throw new AppError("INVALID_STATE", "Winner can be selected only after collections are complete", 409);
  if (collectionState.totalOutstanding !== 0 || collectionState.pendingMemberCount !== 0) throw new AppError("COLLECTIONS_INCOMPLETE", "All member contributions must be collected before selecting a winner", 409);
  const existingWinner = await findWinner(cycle._id);
  if (existingWinner) return toPublic({ ...existingWinner, idempotent: true });
  const winnerMemberId = toObjectId(body.winnerMemberId, "winnerMemberId");
  const eligible = await eligibleWinners(cycleId, userId);
  if (!eligible.some((member) => member._id.toString() === winnerMemberId.toString())) throw new AppError("MEMBER_NOT_ELIGIBLE", "Selected member is not eligible", 400);
  const group = await findGroupById(cycle.groupId);
  const baseTotalAmount = roundRupees(group.totalBhicAmount || group.contributionAmount * group.memberLimit);
  const openingRemainingAmount = roundRupees(cycle.openingRemainingAmount || 0);
  const winnerBidAmount = moneyToRupees(body.winnerBidAmount, "winnerBidAmount");
  const winnerPayoutAmount = moneyToRupees(body.winnerPayoutAmount, "winnerPayoutAmount");
  if (!winnerBidAmount || !winnerPayoutAmount || winnerBidAmount <= 0 || winnerPayoutAmount <= 0) throw new AppError("VALIDATION_ERROR", "winnerBidAmount and winnerPayoutAmount must be positive", 400);
  if (winnerBidAmount <= (group.controlledAmount || 0)) throw new AppError("VALIDATION_ERROR", `Winner amount must be above the controlled amount ${group.controlledAmount || 0}`, 400);
  if (winnerBidAmount >= baseTotalAmount) throw new AppError("VALIDATION_ERROR", "Winner amount must be less than the total Bhishi amount", 400);
  if (openingRemainingAmount > 0 && winnerBidAmount > openingRemainingAmount) {
    throw new AppError("VALIDATION_ERROR", `Winner amount cannot exceed the opening remaining amount ${openingRemainingAmount}`, 400);
  }
  if (winnerBidAmount + winnerPayoutAmount !== baseTotalAmount) throw new AppError("VALIDATION_ERROR", "Winner amount plus winner payout must equal the original Bhishi amount", 400);
  const currentCycleRemaining = openingRemainingAmount > 0
    ? roundRupees(openingRemainingAmount - winnerBidAmount)
    : winnerBidAmount;
  const remainingSummary = await getCycleRemainingSummary({ ...cycle, remainingAmount: currentCycleRemaining });
  const winner = { cycleId: cycle._id, groupId: cycle.groupId, bhicNumber: cycle.bhicNumber, memberId: winnerMemberId, winnerMemberId, winnerName: eligible.find((member) => member._id.toString() === winnerMemberId.toString())?.fullName || null, baseTotalAmount, openingRemainingAmount, winnerBidAmount, winnerPayoutAmount, remainingAmount: currentCycleRemaining, ...remainingSummary, selectedBy: userId, selectedAt: now(), completedAt: null, note: optionalString(body.note, "note", { max: 1000 }), status: "SELECTED", createdAt: now() };
  const result = await createWinner(winner);
  await updateCycle(cycle._id, { winnerId: result.insertedId, baseTotalAmount, openingRemainingAmount, winnerBidAmount, winnerPayoutAmount, remainingAmount: currentCycleRemaining, ...remainingSummary, status: "DISTRIBUTION_PENDING" });
  const winnerMember = eligible.find((member) => member._id.toString() === winnerMemberId.toString());
  await notifyManagerAndQueueMemberWhatsApp({
    managerUserId: userId,
    groupId: cycle.groupId,
    cycleId: cycle._id,
    type: "WINNER_ANNOUNCED",
    title: "Winner announced",
    body: `${winnerMember?.fullName || "A member"} won Bhishi ${cycle.bhicNumber}`,
    templateId: "winner-announcement",
    dedupeKey: `WINNER_ANNOUNCED:${cycle._id.toString()}`,
    content: {
      groupName: group?.name || null,
      bhishiNumber: cycle.bhicNumber,
      winnerName: winnerMember?.fullName || null,
      winnerAmount: winnerPayoutAmount,
      winnerBidAmount,
      selectedAt: winner.selectedAt,
    },
    createdBy: userId,
  });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "WINNER_SELECTED", entityType: "WINNER", entityId: result.insertedId, requestId });
  return toPublic({ ...winner, _id: result.insertedId });
};

export const correctSelectedWinner = async (cycleId, reason, userId, requestId) => {
  if (!reason || reason.trim().length < 5) throw new AppError("VALIDATION_ERROR", "A correction reason of at least 5 characters is required", 400);
  const cycle = await ensureCycle(cycleId, userId);
  const winner = await findWinner(cycle._id);
  if (!winner) throw new AppError("NOT_FOUND", "Winner not found", 404);
  const updated = await correctWinner(cycle._id, { correctedBy: userId, correctionReason: reason.trim() });
  await updateCycle(cycle._id, { winnerId: null, winnerBidAmount: null, winnerPayoutAmount: null, remainingAmount: null, status: "READY_FOR_WINNER_SELECTION" });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "WINNER_CORRECTED", entityType: "WINNER", entityId: winner._id, requestId, reason });
  return toPublic(updated.value || updated);
};

export const completionDecision = async (cycleId, body, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  const winner = await findWinner(cycle._id);
  if (!winner) throw new AppError("NOT_FOUND", "Winner not found for this cycle", 404);
  const remainingSummary = await getCycleRemainingSummary(cycle);
  const decision = requireString(body.decision, "decision", { min: 3, max: 50 });
  if (!["DISTRIBUTE_REMAINING", "START_NEXT_CYCLE"].includes(decision)) {
    throw new AppError("VALIDATION_ERROR", "decision must be DISTRIBUTE_REMAINING or START_NEXT_CYCLE", 400);
  }
  const isIdempotentCompletedDecision = cycle.status === "COMPLETED" && cycle.completionDecision === decision;
  if (!isIdempotentCompletedDecision && !["DISTRIBUTION_PENDING", "DISTRIBUTION_PUBLISHED"].includes(cycle.status)) {
    throw new AppError("INVALID_STATE", "Completion decision is available only after winner selection", 409);
  }
  if (decision === "DISTRIBUTE_REMAINING" && cycle.status !== "DISTRIBUTION_PENDING" && !isIdempotentCompletedDecision) {
    throw new AppError("INVALID_STATE", "Distribution must be pending before choosing DISTRIBUTE_REMAINING", 409);
  }
  if (decision === "START_NEXT_CYCLE" && cycle.status === "DISTRIBUTION_PENDING" && cycle.completionDecision === "DISTRIBUTE_REMAINING") {
    throw new AppError("INVALID_STATE", "Publish the selected distribution before starting the next cycle", 409);
  }
  if (decision === "START_NEXT_CYCLE" && cycle.status === "DISTRIBUTION_PUBLISHED") {
    throw new AppError("INVALID_STATE", "The distribution branch has already been selected; the next cycle must wait for its scheduled date", 409);
  }

  // Idempotency: return existing result if already decided and completed
  if (cycle.status === "COMPLETED" && cycle.completionDecision === decision) {
    const group = await ensureGroup(cycle.groupId, userId);
    const existingCycles = await listCycles(group._id);
    const nextCycle = existingCycles.find((c) => c.bhicNumber === cycle.bhicNumber + 1);
    return toPublic({
      cycleId: cycle._id,
      cycleNumber: cycle.bhicNumber,
      decision,
      winnerBidAmount: winner.winnerBidAmount,
      winnerPayoutAmount: winner.winnerPayoutAmount,
      undistributedAmount: cycle.undistributedAmount || 0,
      carryForwardAmount: cycle.carryForwardAmount || 0,
      ...remainingSummary,
      status: cycle.status,
      nextCycle: nextCycle ? {
        cycleId: nextCycle._id,
        cycleNumber: nextCycle.bhicNumber,
        sourceAmount: nextCycle.sourceAmount || 0,
        contributionRequired: nextCycle.contributionRequired !== false,
        skipContributionCollection: nextCycle.skipContributionCollection === true,
        amountSource: nextCycle.amountSource || null,
        previousCycleId: nextCycle.previousCycleId || null,
        scheduledStart: nextCycle.scheduledStart,
        status: nextCycle.status,
        canStartImmediately: decision === "START_NEXT_CYCLE",
      } : null,
    });
  }

  if (decision === "DISTRIBUTE_REMAINING") {
    await updateCycle(cycle._id, { ...remainingSummary, completionDecision: "DISTRIBUTE_REMAINING", completionDecisionAt: now() });
    await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "COMPLETION_DECISION", entityType: "CYCLE", entityId: cycle._id, requestId, afterSummary: { decision } });
    return toPublic({
      cycleId: cycle._id,
      cycleNumber: cycle.bhicNumber,
      decision: "DISTRIBUTE_REMAINING",
      winnerBidAmount: winner.winnerBidAmount,
      winnerPayoutAmount: winner.winnerPayoutAmount,
      undistributedAmount: remainingSummary.totalRemainingAmount,
      carryForwardAmount: remainingSummary.totalRemainingAmount,
      ...remainingSummary,
      status: cycle.status,
      nextCycle: null,
    });
  }

  // START_NEXT_CYCLE
  await getDatabase().collection("group_members").updateOne(
    { _id: winner.memberId },
    { $set: { allocationStatus: "ALLOCATED", updatedAt: now() }, $addToSet: { wonCycleIds: cycle._id } },
  );
  const group = await ensureGroup(cycle.groupId, userId);
  const carryForwardAmount = remainingSummary.totalRemainingAmount;
  const adjustedSourceAmount = remainingSummary.totalRemainingAmount;
  await updateCycle(cycle._id, {
    status: "COMPLETED",
    completedAt: now(),
    completionDecision: "START_NEXT_CYCLE",
    completionDecisionAt: now(),
    undistributedAmount: remainingSummary.totalRemainingAmount,
    carryForwardAmount,
    ...remainingSummary,
  });
  const completedWinner = await findMember(winner.memberId, cycle.groupId);
  await updateWinner(cycle._id, { bhicNumber: cycle.bhicNumber, winnerMemberId: winner.memberId, winnerName: completedWinner?.fullName || winner.winnerName || null, completedAt: cycle.completedAt || now() });
  await notifyManagerAndQueueMemberWhatsApp({
    managerUserId: userId,
    groupId: cycle.groupId,
    cycleId: cycle._id,
    type: "CYCLE_COMPLETED",
    title: "Bhishi completed",
    body: `Bhishi ${cycle.bhicNumber} in ${group.name} has been completed`,
    templateId: "cycle-completed",
    dedupeKey: `CYCLE_COMPLETED:${cycle._id.toString()}`,
    content: {
      groupName: group.name,
      bhishiNumber: cycle.bhicNumber,
      winnerName: completedWinner?.fullName || null,
      winnerAmount: winner.winnerPayoutAmount,
      completedAt: cycle.completedAt || new Date(),
    },
    createdBy: userId,
  });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CYCLE_COMPLETED", entityType: "CYCLE", entityId: cycle._id, requestId });

  // A published distribution creates a member-wise recovery collection in the next cycle.
  const distributionRecovery = await getDistributionRecovery(cycle._id);
  const hasPublishedDistribution = Boolean(distributionRecovery);
  const skipContributionCollection = false;
  const nextCycleStatus = "COLLECTING_CONTRIBUTIONS";
  const nextExpectedTotal = hasPublishedDistribution
    ? roundRupees(group.contributionAmount * group.memberLimit + distributionRecovery.totalPayableAmount)
    : roundRupees(group.contributionAmount * group.memberLimit);
  const nextTotalOutstanding = nextExpectedTotal;
  const memberDistributedAmounts = distributionRecovery?.memberAmounts || new Map();

  const nextCycleNumber = cycle.bhicNumber + 1;
  const existingCycles = await listCycles(group._id);
  let nextCycle = existingCycles.find((c) => c.bhicNumber === nextCycleNumber);

  if (!nextCycle) {
    const result = await createCycles([{
      groupId: group._id,
      bhicNumber: nextCycleNumber,
      scheduledStart: cycle.scheduledStart,
      status: "SCHEDULED",
      baseTotalAmount: group.totalBhicAmount,
      openingRemainingAmount: hasPublishedDistribution ? 0 : adjustedSourceAmount,
      remainingAmount: hasPublishedDistribution ? 0 : adjustedSourceAmount,
      sourceAmount: nextExpectedTotal,
      contributionRequired: !skipContributionCollection,
      skipContributionCollection,
      amountSource: hasPublishedDistribution ? "PREVIOUS_CYCLE_DISTRIBUTION_WITH_INTEREST" : "PREVIOUS_CYCLE_REMAINING_AMOUNT",
      previousCycleId: cycle._id,
      expectedTotal: nextExpectedTotal,
      totalCollected: 0,
      totalOutstanding: nextTotalOutstanding,
      activeRuleVersion: group.activeRuleVersion || 1,
      createdAt: now(),
      updatedAt: now(),
    }]);
    const insertedId = result.insertedIds ? result.insertedIds["0"] : result.insertedId;
    nextCycle = await findCycle(insertedId);

    const members = await listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, group.memberLimit);
    if (members.length) await createOrUpdateCycleParticipants(nextCycle, members, group, hasPublishedDistribution ? memberDistributedAmounts : new Map());
  } else {
    const preservedTotalCollected = nextCycle.status === "SCHEDULED"
      ? 0
      : roundRupees(nextCycle.totalCollected || 0);
    const preservedTotalOutstanding = Math.max(nextExpectedTotal - preservedTotalCollected, 0);
    await updateCycle(nextCycle._id, {
      sourceAmount: nextExpectedTotal,
      baseTotalAmount: group.totalBhicAmount,
      openingRemainingAmount: hasPublishedDistribution ? 0 : adjustedSourceAmount,
      remainingAmount: hasPublishedDistribution ? 0 : adjustedSourceAmount,
      contributionRequired: !skipContributionCollection,
      skipContributionCollection,
      amountSource: hasPublishedDistribution ? "PREVIOUS_CYCLE_DISTRIBUTION_WITH_INTEREST" : "PREVIOUS_CYCLE_REMAINING_AMOUNT",
      previousCycleId: cycle._id,
      expectedTotal: nextExpectedTotal,
      totalCollected: preservedTotalCollected,
      totalOutstanding: preservedTotalOutstanding,
      status: nextCycle.status === "SCHEDULED" ? nextCycleStatus : nextCycle.status,
    });
    nextCycle = await findCycle(nextCycle._id);

    const members = await listMembers(group._id, { membershipStatus: "ACTIVE" }, 0, group.memberLimit);
    if (members.length) await createOrUpdateCycleParticipants(nextCycle, members, group, hasPublishedDistribution ? memberDistributedAmounts : new Map());
  }

  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "NEXT_CYCLE_CREATED", entityType: "CYCLE", entityId: nextCycle._id, requestId, afterSummary: { cycleNumber: nextCycleNumber, skipContributionCollection, expectedTotal: nextExpectedTotal } });

  return toPublic({
    cycleId: cycle._id,
    cycleNumber: cycle.bhicNumber,
    decision: "START_NEXT_CYCLE",
    winnerBidAmount: winner.winnerBidAmount,
    winnerPayoutAmount: winner.winnerPayoutAmount,
    undistributedAmount: remainingSummary.totalRemainingAmount,
    carryForwardAmount,
    ...remainingSummary,
    status: "COMPLETED",
    nextCycle: {
      cycleId: nextCycle._id,
      cycleNumber: nextCycle.bhicNumber,
      sourceAmount: nextCycle.sourceAmount || 0,
      contributionRequired: nextCycle.contributionRequired !== false,
      skipContributionCollection: nextCycle.skipContributionCollection === true,
      amountSource: nextCycle.amountSource || null,
      previousCycleId: nextCycle.previousCycleId || null,
      scheduledStart: nextCycle.scheduledStart,
      status: nextCycle.status,
      canStartImmediately: true,
    },
  });
};

const formatDateTimeInTimezone = (date, timezone) => {
  const d = new Date(date);
  const dateStr = d.toLocaleDateString("en-CA", { timeZone: timezone });
  const timeStr = d.toLocaleTimeString("en-GB", { timeZone: timezone, hour12: false, hour: "2-digit", minute: "2-digit" });
  return { distributionDate: dateStr, distributionTime: timeStr };
};

const getDistributionEligibility = async (cycle) => {
  const [winners, participants] = await Promise.all([
    listWinners(cycle.groupId),
    listParticipants(cycle._id),
  ]);
  const excludedWinnerIds = getExcludedWinnerIds(winners);
  const winnerMembers = await Promise.all(excludedWinnerIds.map((memberId) => findMember(toObjectId(memberId, "memberId"), cycle.groupId)));
  const excludedWinnerNames = winnerMembers.map((member, index) => member?.fullName || winners.find((winner) => (winner.memberId || winner.winnerMemberId)?.toString() === excludedWinnerIds[index])?.winnerName || null);
  const participantIds = new Set(participants.map((participant) => participant.memberId.toString()));
  const members = await listMembers(cycle.groupId, { membershipStatus: "ACTIVE" }, 0, 1000);
  const eligibleMembers = members.filter((member) => participantIds.has(member._id.toString()) && !excludedWinnerIds.includes(member._id.toString()));
  return { eligibleMembers, excludedWinnerIds, excludedWinnerNames };
};

export const createDistributionDraft = async (cycleId, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  if (cycle.status !== "DISTRIBUTION_PENDING") throw new AppError("INVALID_STATE", "Cycle must be in DISTRIBUTION_PENDING before creating distribution draft", 409);
  if (cycle.completionDecision !== "DISTRIBUTE_REMAINING") {
    throw new AppError("COMPLETION_DECISION_REQUIRED", "Choose DISTRIBUTE_REMAINING before opening the distribution flow", 409);
  }
  const existing = await findDistribution(cycle._id);
  if (existing) return toPublic(await buildDistributionResponse(cycle, existing, await listDistributionItems(existing._id)));
  const group = await findGroupById(cycle.groupId);
  const rate = Number(group.rules?.defaultInterestRate || 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new AppError("VALIDATION_ERROR", "Interest rate must be between 0 and 100", 400);
  const remainingSummary = await getCycleRemainingSummary(cycle);
  const sourceAmount = remainingSummary.totalRemainingAmount;
  const eligibility = await getDistributionEligibility(cycle);
  const createdAt = now();
  const dateTime = formatDateTimeInTimezone(createdAt, cycle.timezone || group.timezone || "Asia/Kolkata");
  const distribution = { cycleId: cycle._id, groupId: cycle.groupId, sourceAmount, status: "DRAFT", ruleVersionId: group.activeRuleVersion, interestRate: rate, totalDistributedAmount: 0, totalInterestAmount: 0, totalPayableAmount: 0, undistributedAmount: sourceAmount, carryForwardAmount: sourceAmount, distributionDate: dateTime.distributionDate, distributionTime: dateTime.distributionTime, timezone: cycle.timezone || group.timezone || "Asia/Kolkata", createdBy: userId, createdAt, updatedAt: createdAt };
  const result = await createDistribution(distribution);
  if (eligibility.eligibleMembers.length) {
    await createDistributionItems(eligibility.eligibleMembers.map((member) => ({
      distributionId: result.insertedId,
      cycleId: cycle._id,
      memberId: member._id,
      amount: 0,
      baseAmount: 0,
      interestRate: rate,
      interestAmount: 0,
      totalAmount: 0,
      finalAmount: 0,
      status: "DRAFT",
      createdAt: now(),
      updatedAt: now(),
    })));
  }
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "DISTRIBUTION_DRAFT_CREATED", entityType: "DISTRIBUTION", entityId: result.insertedId, requestId });
  return toPublic(await buildDistributionResponse(cycle, { ...distribution, _id: result.insertedId }, await listDistributionItems(result.insertedId)));
};

export const getDistribution = async (cycleId, userId) => {
  const cycle = await ensureCycle(cycleId, userId);
  const distribution = await findDistribution(cycle._id);
  if (!distribution) throw new AppError("NOT_FOUND", "Distribution draft not found", 404);
  return toPublic(await buildDistributionResponse(cycle, distribution, await listDistributionItems(distribution._id)));
};

const buildDistributionResponse = async (cycle, distribution, items) => {
  const winner = await findWinner(cycle._id);
  const winnerMemberId = winner ? winner.memberId : null;
  const winnerMember = winnerMemberId ? await findMember(winnerMemberId, cycle.groupId) : null;
  const eligibility = await getDistributionEligibility(cycle);
  const eligibleIds = new Set(eligibility.eligibleMembers.map((member) => member._id.toString()));
  const dateTime = formatDateTimeInTimezone(distribution.createdAt, cycle.timezone || "Asia/Kolkata");
  const transformedItems = [];
  for (const item of items) {
    if (!eligibleIds.has(item.memberId.toString())) continue;
    const memberObjectId = toObjectId(item.memberId, "memberId");
    const member = await findMember(memberObjectId, cycle.groupId);
    const amount = distributionItemBaseAmount(item);
    const interestAmount = Number(item.interestAmount ?? 0);
    const totalAmount = distributionItemPayableAmount(item) || amount + interestAmount;
    transformedItems.push({
      id: item._id,
      memberId: item.memberId,
      memberName: member ? member.fullName : null,
      amount,
      baseAmount: amount,
      interestRate: item.interestRate || 0,
      interestAmount,
      totalAmount,
      finalAmount: totalAmount,
      status: item.status || "PENDING",
      ledgerEntryId: item.ledgerEntryId || null,
      isWinner: Boolean(winner && item.memberId.toString() === winner.memberId.toString()),
    });
  }
  // Recalculate from persisted items so legacy distributions cannot expose
  // stale zero totals after the item-level amounts were saved.
  const totalDistributedAmount = roundRupees(transformedItems.reduce((sum, item) => sum + item.amount, 0));
  const totalInterestAmount = roundRupees(transformedItems.reduce((sum, item) => sum + item.interestAmount, 0));
  const totalPayableAmount = roundRupees(transformedItems.reduce((sum, item) => sum + item.totalAmount, 0));
  const undistributedAmount = distribution.undistributedAmount !== undefined ? distribution.undistributedAmount : distribution.sourceAmount - totalDistributedAmount;
  const carryForwardAmount = distribution.carryForwardAmount !== undefined ? distribution.carryForwardAmount : undistributedAmount;
  return {
    id: distribution._id,
    cycleId: cycle._id,
    cycleNumber: cycle.bhicNumber,
    groupId: cycle.groupId,
    bhicNumber: cycle.bhicNumber,
    status: distribution.status,
    winnerMemberId,
    winnerName: winnerMember?.fullName || winner?.winnerName || null,
    winnerBidAmount: cycle.winnerBidAmount,
    winnerPayoutAmount: cycle.winnerPayoutAmount,
    sourceAmount: distribution.sourceAmount,
    interestRate: distribution.interestRate || 0,
    distributionDate: dateTime.distributionDate,
    distributionTime: dateTime.distributionTime,
    timezone: cycle.timezone || "Asia/Kolkata",
    items: transformedItems,
    excludedWinnerIds: eligibility.excludedWinnerIds,
    excludedWinnerNames: eligibility.excludedWinnerNames,
    totalDistributedAmount,
    totalInterestAmount,
    totalPayableAmount,
    undistributedAmount,
    carryForwardAmount,
    createdAt: distribution.createdAt || distribution.publishedAt || now(),
    updatedAt: distribution.updatedAt || distribution.createdAt || distribution.publishedAt || now(),
    publishedAt: distribution.publishedAt || null,
  };
};

export const updateDistributionInputs = async (cycleId, body, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  if (cycle.completionDecision !== "DISTRIBUTE_REMAINING") throw new AppError("COMPLETION_DECISION_REQUIRED", "Choose DISTRIBUTE_REMAINING before editing distribution", 409);
  const distribution = await findDistribution(cycle._id);
  if (!distribution) throw new AppError("NOT_FOUND", "Distribution draft not found", 404);
  if (distribution.status !== "DRAFT") throw new AppError("INVALID_STATE", "Published distribution cannot be edited", 409);
  const sourceAmount = body.sourceAmount === undefined ? distribution.sourceAmount : moneyToRupees(body.sourceAmount, "sourceAmount");
  const expectedSourceAmount = (cycle.totalRemainingAmount !== undefined
    ? roundRupees(cycle.totalRemainingAmount)
    : (await getCycleRemainingSummary(cycle)).totalRemainingAmount);
  if (sourceAmount !== expectedSourceAmount) {
    throw new AppError("VALIDATION_ERROR", `Source amount must equal the current cycle remaining amount ${expectedSourceAmount}`, 409);
  }
  const interestRate = body.interestRate === undefined ? distribution.interestRate : Number(body.interestRate);
  if (!Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100) throw new AppError("VALIDATION_ERROR", "interestRate must be between 0 and 100", 400);
  const eligibility = await getDistributionEligibility(cycle);
  const excludedWinnerIds = new Set(eligibility.excludedWinnerIds);
  const participants = await listParticipants(cycle._id);
  const validMemberIds = new Set(participants.map((p) => p.memberId.toString()));
  const items = Array.isArray(body.items) ? body.items : [];
  const seenMemberIds = new Set();
  const expectedMemberIds = new Set(eligibility.eligibleMembers.map((member) => member._id.toString()));
  const fieldErrors = [];
  let totalDistributedAmount = 0;
  let totalInterestAmount = 0;
  const itemInputs = [];
  for (const item of items) {
    if (!item.memberId) throw new AppError("VALIDATION_ERROR", "memberId is required for each item", 400);
    const memberObjectId = toObjectId(item.memberId, "memberId");
    const memberKey = memberObjectId.toString();
    if (seenMemberIds.has(memberKey)) fieldErrors.push({ field: `items[${item.memberId}].memberId`, code: "DUPLICATE_MEMBER", message: "Member IDs must be unique" });
    seenMemberIds.add(memberKey);
    const rawAmount = item.baseAmount === undefined ? item.amount : item.baseAmount;
    const amount = moneyToRupees(rawAmount, `items[${item.memberId}].baseAmount`);
    if (amount < 0) throw new AppError("VALIDATION_ERROR", `Amount for member ${item.memberId} must be >= 0`, 400);
    if (excludedWinnerIds.has(item.memberId.toString())) throw new AppError("DISTRIBUTION_MEMBER_EXCLUDED", `Previous winner ${item.memberId} cannot be in distribution items`, 409);
    if (!validMemberIds.has(memberKey)) throw new AppError("VALIDATION_ERROR", `Member ${item.memberId} is not a participant of this cycle`, 409);
    const member = await findMember(memberObjectId, cycle.groupId);
    if (!member || member.membershipStatus !== "ACTIVE") throw new AppError("VALIDATION_ERROR", `Member ${item.memberId} is not active`, 409);
    const { interestAmount, finalAmount: totalAmount } = calculateDistributionAmounts(amount, interestRate);
    itemInputs.push({ memberId: memberObjectId, amount, baseAmount: amount, interestRate, interestAmount, totalAmount, finalAmount: totalAmount, status: "DRAFT" });
    totalDistributedAmount += amount;
    totalInterestAmount += interestAmount;
  }
  const missingMemberIds = [...expectedMemberIds].filter((id) => !seenMemberIds.has(id));
  if (missingMemberIds.length) fieldErrors.push({ field: "items", code: "INCOMPLETE_MEMBER_LIST", message: "Every eligible member must be included", memberIds: missingMemberIds });
  if (totalDistributedAmount !== sourceAmount) fieldErrors.push({ field: "sourceAmount", code: "TOTAL_MISMATCH", message: `Total base amount must equal sourceAmount ${sourceAmount}` });
  if (fieldErrors.length) throw new AppError("VALIDATION_ERROR", "Distribution input is invalid", 400, { fields: fieldErrors });
  const database = getDatabase();
  await database.collection("distribution_items").deleteMany({ distributionId: distribution._id });
  await createDistributionItems(itemInputs.map((item) => ({ ...item, distributionId: distribution._id, cycleId: cycle._id, createdAt: now(), updatedAt: now() })));
  const undistributedAmount = sourceAmount - totalDistributedAmount;
  const totalPayableAmount = totalDistributedAmount + totalInterestAmount;
  const carryForwardAmount = undistributedAmount;
  const updated = await updateDistribution(cycle._id, { sourceAmount, interestRate, totalDistributedAmount, totalInterestAmount, totalPayableAmount, undistributedAmount, carryForwardAmount, updatedAt: now() });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "DISTRIBUTION_UPDATED", entityType: "DISTRIBUTION", entityId: distribution._id, requestId });
  return toPublic(await buildDistributionResponse(cycle, updated.value || updated, await listDistributionItems(distribution._id)));
};

export const validateDistribution = async (cycleId, userId) => {
  const result = await getDistribution(cycleId, userId);
  const cycle = await ensureCycle(cycleId, userId);
  if (cycle.completionDecision !== "DISTRIBUTE_REMAINING") throw new AppError("COMPLETION_DECISION_REQUIRED", "Choose DISTRIBUTE_REMAINING before validating distribution", 409);
  const errors = [];
  const eligible = await getDistributionEligibility(cycle);
  const eligibleIds = new Set(eligible.eligibleMembers.map((member) => member._id.toString()));
  const itemIds = result.items.map((item) => item.memberId.toString());
  if (result.items.length === 0) errors.push({ field: "items", code: "NO_ITEMS", message: "Distribution has no valid items" });
  if (itemIds.length !== new Set(itemIds).size) errors.push({ field: "items", code: "DUPLICATE_MEMBER", message: "Member IDs must be unique" });
  if (itemIds.some((id) => !eligibleIds.has(id)) || itemIds.length !== eligibleIds.size) errors.push({ field: "items", code: "INCOMPLETE_MEMBER_LIST", message: "All and only eligible members must be included" });
  const expectedSourceAmount = cycle.totalRemainingAmount !== undefined
    ? roundRupees(cycle.totalRemainingAmount)
    : (await getCycleRemainingSummary(cycle)).totalRemainingAmount;
  if (result.sourceAmount !== expectedSourceAmount) errors.push({ field: "sourceAmount", code: "SOURCE_AMOUNT_MISMATCH", message: "Source amount must equal the total remaining amount" });
  if (result.totalDistributedAmount !== result.sourceAmount) errors.push({ field: "items", code: "TOTAL_MISMATCH", message: "Total base amount must equal source amount" });
  const valid = errors.length === 0;
  return { valid, sourceAmount: roundRupees(result.sourceAmount), totalBaseAmount: roundRupees(result.totalDistributedAmount), totalInterestAmount: roundRupees(result.totalInterestAmount), totalFinalAmount: roundRupees(result.totalPayableAmount), errors };
};

export const publishDistribution = async (cycleId, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  const distribution = await findDistribution(cycle._id);
  if (!distribution) throw new AppError("NOT_FOUND", "Distribution draft not found", 404);
  if (distribution.status === "PUBLISHED") return toPublic(await buildDistributionResponse(cycle, distribution, await listDistributionItems(distribution._id)));
  if (cycle.status !== "DISTRIBUTION_PENDING") throw new AppError("INVALID_STATE", "Cycle must be in DISTRIBUTION_PENDING to publish distribution", 409);
  if (cycle.completionDecision !== "DISTRIBUTE_REMAINING") throw new AppError("COMPLETION_DECISION_REQUIRED", "Choose DISTRIBUTE_REMAINING before publishing distribution", 409);

  return withTransaction(async (session) => {
    const database = getDatabase();
    const lockedCycle = await database.collection("cycles").findOne({ _id: cycle._id }, { session });
    const lockedDistribution = await database.collection("distributions").findOne({ _id: distribution._id }, { session });
    if (lockedDistribution.status === "PUBLISHED") return toPublic(await buildDistributionResponse(lockedCycle, lockedDistribution, await listDistributionItems(lockedDistribution._id)));
    const items = await database.collection("distribution_items").find({ distributionId: lockedDistribution._id }).sort({ memberId: 1 }).toArray();
    const eligibility = await getDistributionEligibility(lockedCycle);
    const eligibleIds = new Set(eligibility.eligibleMembers.map((member) => member._id.toString()));
    const itemIds = items.map((item) => item.memberId.toString());
    if (items.length !== eligibleIds.size || new Set(itemIds).size !== itemIds.length || itemIds.some((id) => !eligibleIds.has(id))) {
      throw new AppError("VALIDATION_ERROR", "All and only eligible members must be included", 409, { fields: [{ field: "items", code: "INCOMPLETE_MEMBER_LIST" }] });
    }
    const totalBaseAmount = roundRupees(items.reduce((sum, item) => sum + distributionItemBaseAmount(item), 0));
    const lockedRemainingSummary = await getCycleRemainingSummary(lockedCycle);
    if (totalBaseAmount !== roundRupees(lockedDistribution.sourceAmount) || totalBaseAmount !== lockedRemainingSummary.totalRemainingAmount) throw new AppError("VALIDATION_ERROR", "Total base amount must equal the total remaining amount", 409);
    const publishedAt = now();
    const ledger = database.collection("ledger_entries");
    for (const item of items) {
      const { interestAmount, finalAmount } = calculateDistributionAmounts(distributionItemBaseAmount(item), lockedDistribution.interestRate || 0);
      const entry = await ledger.findOneAndUpdate(
        { distributionItemId: item._id },
        { $setOnInsert: { groupId: lockedDistribution.groupId, cycleId: lockedCycle._id, memberId: item.memberId, distributionId: lockedDistribution._id, distributionItemId: item._id, debitAmount: 0, creditAmount: finalAmount, type: "DISTRIBUTION", createdAt: publishedAt } },
        { upsert: true, returnDocument: "after", session },
      );
      const ledgerEntry = entry.value || entry;
      await database.collection("distribution_items").updateOne({ _id: item._id }, { $set: { interestRate: lockedDistribution.interestRate, interestAmount, finalAmount, totalAmount: finalAmount, status: "PUBLISHED", ledgerEntryId: ledgerEntry._id, updatedAt: publishedAt } }, { session });
    }
    const publishedDateTime = formatDateTimeInTimezone(publishedAt, lockedDistribution.timezone || lockedCycle.timezone || "Asia/Kolkata");
    await database.collection("distributions").updateOne({ _id: lockedDistribution._id, status: "DRAFT" }, { $set: { status: "PUBLISHED", publishedBy: userId, publishedAt, distributionDate: publishedDateTime.distributionDate, distributionTime: publishedDateTime.distributionTime, updatedAt: publishedAt } }, { session });
    await database.collection("cycles").updateOne({ _id: lockedCycle._id, status: "DISTRIBUTION_PENDING" }, { $set: { status: "DISTRIBUTION_PUBLISHED", updatedAt: publishedAt } }, { session });
    const published = await database.collection("distributions").findOne({ _id: lockedDistribution._id }, { session });
    const publishedItems = await database.collection("distribution_items").find({ distributionId: lockedDistribution._id }).toArray();
    return toPublic(await buildDistributionResponse(lockedCycle, published, publishedItems));
  }).then(async (publishedResult) => {
    await createNotification({ recipientUserId: userId, groupId: cycle.groupId, cycleId: cycle._id, type: "DISTRIBUTION_PUBLISHED", title: "Distribution published", body: `Distribution for BHIC ${cycle.bhicNumber} was published`, createdAt: now() });
    await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "DISTRIBUTION_PUBLISHED", entityType: "DISTRIBUTION", entityId: distribution._id, requestId });
    return publishedResult;
  });
};

export const completeBhicCycle = async (cycleId, userId, requestId) => {
  const cycle = await ensureCycle(cycleId, userId);
  if (cycle.status === "COMPLETED") return toPublic(cycle);
  if (cycle.status !== "DISTRIBUTION_PUBLISHED") throw new AppError("INVALID_STATE", "Distribution must be published before completing the cycle", 409);
  const distribution = await findDistribution(cycle._id);
  if (!distribution || distribution.status !== "PUBLISHED") throw new AppError("INVALID_STATE", "A published distribution is required", 409);
  const missingLedger = await getDatabase().collection("distribution_items").countDocuments({ distributionId: distribution._id, $or: [{ ledgerEntryId: { $exists: false } }, { ledgerEntryId: null }] });
  if (missingLedger) throw new AppError("INVALID_STATE", "All distribution ledger entries must exist before completion", 409);
  const completedAt = now();
  await withTransaction(async (session) => {
    await getDatabase().collection("cycles").updateOne({ _id: cycle._id, status: "DISTRIBUTION_PUBLISHED" }, { $set: { status: "COMPLETED", completedAt, updatedAt: completedAt } }, { session });
  });
  await writeAuditLog({ actorType: "MANAGER", actorId: userId, action: "CYCLE_COMPLETED", entityType: "CYCLE", entityId: cycle._id, requestId });
  return toPublic(await findCycle(cycle._id));
};

export const getGroupDashboard = async (groupId, userId) => {
  const group = await findGroup(toObjectId(groupId, "groupId"), userId);
  if (!group) throw new AppError("NOT_FOUND", "Group not found", 404);
  const [memberCount, members, cycles] = await Promise.all([
    countActiveMembers(group._id),
    listMemberPreviews(group._id, { membershipStatus: "ACTIVE" }, 0, Math.min(group.memberLimit, 5)),
    listCycles(group._id),
  ]);
  let currentCycle = cycles.find((cycle) => !["COMPLETED", "CANCELLED"].includes(cycle.status)) || cycles[cycles.length - 1];
  let workflow = getWorkflowState(cycles);
  const nextCycle = currentCycle
    ? cycles.find((cycle) => cycle.bhicNumber > currentCycle.bhicNumber && !["COMPLETED", "CANCELLED"].includes(cycle.status)) || null
    : null;
  if (currentCycle) await ensureActiveCycleParticipants(currentCycle, userId);
  let participants = currentCycle ? await listParticipants(currentCycle._id) : [];
  let collectionState = null;
  if (currentCycle) {
    collectionState = await reconcileCollectionState(currentCycle);
    currentCycle = collectionState.cycle;
    participants = collectionState.participants;
    const cycleIndex = cycles.findIndex((item) => item._id.toString() === currentCycle._id.toString());
    if (cycleIndex >= 0) cycles[cycleIndex] = currentCycle;
    workflow = getWorkflowState(cycles);
  }
  const winners = await listWinners(group._id);
  const winnerMemberIds = winners.map((winner) => winner.memberId).filter(Boolean);
  const winnerMembers = winnerMemberIds.length
    ? await getDatabase().collection("group_members").find(
      { _id: { $in: winnerMemberIds } },
      { projection: { fullName: 1 } },
    ).toArray()
    : [];
  const winnerNames = new Map(winnerMembers.map((member) => [member._id.toString(), member.fullName]));
  const lastCompletedCycle = [...cycles]
    .filter((cycle) => cycle.status === "COMPLETED")
    .sort((a, b) => (b.bhicNumber || 0) - (a.bhicNumber || 0))[0] || null;
  const lastCompletedDistribution = lastCompletedCycle ? await findDistribution(lastCompletedCycle._id) : null;
  const lastCompletedDistributionItems = lastCompletedDistribution
    ? await listDistributionItems(lastCompletedDistribution._id)
    : [];
  const lastCompletedInterestAmount = roundRupees(lastCompletedDistributionItems.reduce(
    (sum, item) => sum + Number(item.interestAmount || 0),
    0,
  ));
  const lastCompletedRemainingAmount = roundRupees(
    lastCompletedCycle?.remainingAmount
      ?? lastCompletedCycle?.undistributedAmount
      ?? lastCompletedDistribution?.sourceAmount
      ?? 0,
  );
  const dashboardRemainingSummary = currentCycle
    ? await getCycleRemainingSummary(currentCycle)
    : { currentCycleRemainingAmount: 0, lastRemainingAmount: lastCompletedRemainingAmount, lastInterestAmount: lastCompletedInterestAmount, lastRemainingAmountWithInterest: roundRupees(lastCompletedRemainingAmount + lastCompletedInterestAmount), totalRemainingAmount: roundRupees(lastCompletedRemainingAmount + lastCompletedInterestAmount) };
  const cycleNumbers = new Map(cycles.map((cycle) => [cycle._id.toString(), cycle.bhicNumber]));
  const winnerByMember = new Map();
  for (const winner of winners) {
    const memberKey = winner.memberId.toString();
    if (!winnerByMember.has(memberKey)) {
      winnerByMember.set(memberKey, {
        winnerBhishiNumber: cycleNumbers.get(winner.cycleId?.toString()) || null,
        winnerCycleId: winner.cycleId,
        winnerId: winner._id,
      });
    }
  }
  const winnerHistory = winners.map((winner) => ({
    winnerId: winner._id,
    memberId: winner.memberId,
    memberName: winnerNames.get(winner.memberId.toString()) || null,
    bhishiNumber: cycleNumbers.get(winner.cycleId?.toString()) || null,
    winnerAmount: winner.winnerPayoutAmount ?? winner.winnerBidAmount ?? 0,
    cycleId: winner.cycleId,
    selectedAt: winner.selectedAt,
  }));
  const latestWinnerRecord = winners[0] || null;
  const latestWinner = latestWinnerRecord ? {
    name: winnerNames.get(latestWinnerRecord.memberId.toString()) || null,
    amount: latestWinnerRecord.winnerPayoutAmount ?? latestWinnerRecord.winnerBidAmount ?? 0,
    date: latestWinnerRecord.selectedAt ? dateOnlyInTimezone(latestWinnerRecord.selectedAt, group.timezone || "Asia/Kolkata") : null,
  } : null;
  const paidMemberCount = collectionState?.paidMemberCount || 0;
  const pendingMemberCount = collectionState?.pendingMemberCount || 0;
  const memberStatus = new Map(participants.map((item) => [item.memberId.toString(), item.collectionStatus]));
  const memberPreview = members.map((member) => {
    const fullName = member.fullName || "";
    const initials = fullName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join("");
    const winner = winnerByMember.get(member._id.toString());
    return {
      memberId: member._id,
      fullName,
      initials,
      mobileNumber: member.primaryContactNumber || null,
      ...(member.photoUrl ? { photoUrl: member.photoUrl } : {}),
      membershipStatus: member.membershipStatus,
      status: winner ? "WINNER" : member.membershipStatus,
      displayStatus: winner ? "WINNER" : member.membershipStatus,
      isWinner: Boolean(winner),
      ...(winner || {}),
      collectionStatus: memberStatus.get(member._id.toString()) || null,
    };
  });
  return toPublic({
    group: {
      groupId: group._id,
      name: group.name,
      frequency: group.cyclePeriod,
      contributionAmount: group.contributionAmount,
      controlledAmount: group.controlledAmount || 0,
      memberLimit: group.memberLimit,
    },
    summary: {
      totalFund: group.totalBhicAmount,
      baseTotalFund: group.totalBhicAmount,
      remainingAmount: dashboardRemainingSummary.totalRemainingAmount,
      currentCycleRemainingAmount: dashboardRemainingSummary.currentCycleRemainingAmount,
      lastRemainingAmount: dashboardRemainingSummary.lastRemainingAmount,
      lastInterestAmount: dashboardRemainingSummary.lastInterestAmount,
      lastRemainingAmountWithInterest: dashboardRemainingSummary.lastRemainingAmountWithInterest,
      totalRemainingAmount: dashboardRemainingSummary.totalRemainingAmount,
      lastCompletedCycleNumber: lastCompletedCycle?.bhicNumber || null,
      lastCompletedRemainingAmount: dashboardRemainingSummary.lastRemainingAmount,
      lastCompletedTotalInterestAmount: dashboardRemainingSummary.lastInterestAmount,
      totalCollected: collectionState?.totalCollected || 0,
      totalOutstanding: collectionState?.totalOutstanding || 0,
      totalMembers: memberCount,
      paidMemberCount,
      pendingMemberCount,
    },
    cycle: currentCycle ? {
      cycleId: currentCycle._id,
      bhicNumber: currentCycle.bhicNumber,
      status: currentCycle.status,
      baseTotalAmount: group.totalBhicAmount,
      openingRemainingAmount: currentCycle.openingRemainingAmount || 0,
      remainingAmount: currentCycle.remainingAmount || currentCycle.openingRemainingAmount || 0,
      currentCycleRemainingAmount: dashboardRemainingSummary.currentCycleRemainingAmount,
      lastRemainingAmountWithInterest: dashboardRemainingSummary.lastRemainingAmountWithInterest,
      totalRemainingAmount: dashboardRemainingSummary.totalRemainingAmount,
      nextScheduledDateTime: currentCycle.scheduledStart,
    } : null,
    scheduledStart: currentCycle?.scheduledStart || null,
    currentCycleNumber: currentCycle?.bhicNumber || null,
    nextCycleNumber: nextCycle?.bhicNumber || null,
    nextScheduledDateTime: nextCycle?.scheduledStart || currentCycle?.scheduledStart || null,
    nextCycle: nextCycle ? {
      cycleId: nextCycle._id,
      bhicNumber: nextCycle.bhicNumber,
      status: nextCycle.status,
      scheduledStart: nextCycle.scheduledStart,
      nextScheduledDateTime: nextCycle.scheduledStart,
    } : null,
    workflow,
    memberPreview,
    members: memberPreview,
    latestWinner,
    winnerHistory,
  });
};

export const getManagerNotifications = async (userId, query) => {
  const limit = page(query.limit, 20, 100);
  const pageNumber = page(query.page, 1, 1000000);
  const [items, total] = await Promise.all([listNotifications(userId, (pageNumber - 1) * limit, limit), countNotifications(userId)]);
  return { items: toPublic(items), total, page: pageNumber, pageSize: limit, hasNextPage: pageNumber * limit < total };
};

export const readNotification = async (notificationId, userId) => {
  const item = await markNotificationRead(toObjectId(notificationId, "notificationId"), userId);
  if (!item) throw new AppError("NOT_FOUND", "Notification not found", 404);
  return toPublic(item);
};

export const readAllNotifications = async (userId) => { const result = await markAllNotificationsRead(userId); return { modifiedCount: result.modifiedCount }; };

export const queueWhatsAppMessage = async (body, userId, requestId) => {
  const memberId = toObjectId(body.memberId, "memberId");
  const groupId = toObjectId(body.groupId, "groupId");
  await ensureGroup(groupId, userId);
  const messageType = requireString(body.messageType || "GROUP_INFORMATION", "messageType", { min: 3, max: 60 });
  const recipientNumber = normalizeMobileNumber(body.recipientNumber);
  const result = await createWhatsAppMessage({ memberId, groupId, cycleId: body.cycleId ? toObjectId(body.cycleId, "cycleId") : undefined, messageType, templateId: body.templateId || messageType.toLowerCase(), recipientNumber, status: "QUEUED", attemptCount: 0, content: body.content || {}, queuedAt: now(), createdBy: userId, requestId });
  return toPublic({ ...result, _id: result.insertedId });
};
