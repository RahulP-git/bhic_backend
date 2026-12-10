import { roundRupees } from "../../common/mongo.js";

export const collectionNumber = (value) => roundRupees(Number(value) || 0);

export const normalizeParticipantCollection = (participant) => {
  const regularCollectedAmount = collectionNumber(participant.regularCollectedAmount ?? 0);
  const distributionCollectedAmount = collectionNumber(participant.distributionCollectedAmount ?? 0);
  const collectedAmount = collectionNumber(
    participant.regularCollectedAmount !== undefined || participant.distributionCollectedAmount !== undefined
      ? regularCollectedAmount + distributionCollectedAmount
      : participant.collectedAmount,
  );
  const expectedContribution = collectionNumber(participant.expectedContribution);
  const regularContributionAmount = collectionNumber(participant.regularContributionAmount ?? expectedContribution);
  const distributionRecoveryAmount = collectionNumber(participant.distributionRecoveryAmount ?? 0);
  const regularOutstanding = collectionNumber(Math.max(regularContributionAmount - regularCollectedAmount, 0));
  const distributionOutstanding = collectionNumber(Math.max(distributionRecoveryAmount - distributionCollectedAmount, 0));
  const outstandingAmount = collectionNumber(Math.max(expectedContribution - collectedAmount, 0));
  const collectionStatus = outstandingAmount === 0 ? "PAID" : collectedAmount > 0 ? "PARTIAL" : "UNPAID";
  return {
    ...participant,
    expectedContribution,
    regularContributionAmount,
    distributionRecoveryAmount,
    regularCollectedAmount,
    distributionCollectedAmount,
    collectedAmount,
    outstandingAmount,
    regularOutstanding,
    distributionOutstanding,
    nextCollectionPhase: regularOutstanding > 0
      ? "REGULAR_CONTRIBUTION"
      : distributionOutstanding > 0 ? "DISTRIBUTION_RECOVERY" : null,
    collectionStatus,
    distributionStatus: participant.distributionRecoveryAmount > 0
      ? (distributionCollectedAmount >= participant.distributionRecoveryAmount ? "PAID" : "PENDING")
      : "NOT_REQUIRED",
  };
};

export const summarizeParticipantCollections = (participants, fallbackExpectedTotal = 0) => {
  const normalizedParticipants = participants.map(normalizeParticipantCollection);
  const expectedTotal = collectionNumber(normalizedParticipants.length
    ? normalizedParticipants.reduce((sum, item) => sum + item.expectedContribution, 0)
    : fallbackExpectedTotal);
  const totalCollected = collectionNumber(normalizedParticipants.reduce((sum, item) => sum + item.collectedAmount, 0));
  const totalOutstanding = collectionNumber(Math.max(expectedTotal - totalCollected, 0));
  const paidMemberCount = normalizedParticipants.filter((item) => item.outstandingAmount === 0).length;
  const pendingMemberCount = normalizedParticipants.length - paidMemberCount;
  return {
    participants: normalizedParticipants,
    expectedTotal,
    totalCollected,
    totalOutstanding,
    totalMembers: normalizedParticipants.length,
    paidMemberCount,
    pendingMemberCount,
    partialMemberCount: normalizedParticipants.filter((item) => item.collectionStatus === "PARTIAL").length,
    unpaidMemberCount: normalizedParticipants.filter((item) => item.collectionStatus === "UNPAID").length,
  };
};

export const isCollectionComplete = (summary) => summary.totalOutstanding === 0
  && summary.totalMembers > 0
  && summary.pendingMemberCount === 0;

export const duplicateCollectionKey = ({ cycleId, memberId, collectionPhase, amount, idempotencyKey }) =>
  idempotencyKey
    ? `${cycleId}:${memberId}:${collectionPhase}:${idempotencyKey}`
    : `${cycleId}:${memberId}:${collectionPhase}:${amount}`;

export const getExcludedWinnerIds = (winners) => [...new Set(
  winners.map((winner) => (winner.memberId || winner.winnerMemberId)?.toString()).filter(Boolean),
)];

export const sortCompletedCycleHistory = (cycles) => [...cycles]
  .filter((cycle) => cycle.status === "COMPLETED")
  .sort((a, b) => (a.bhicNumber || 0) - (b.bhicNumber || 0));
