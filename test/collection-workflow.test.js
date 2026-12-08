import test from "node:test";
import assert from "node:assert/strict";
import {
  duplicateCollectionKey,
  getExcludedWinnerIds,
  isCollectionComplete,
  sortCompletedCycleHistory,
  summarizeParticipantCollections,
} from "../server/modules/bhic/collection-state.js";

const participant = (memberId, regularCollectedAmount, expectedContribution = 25000) => ({
  _id: memberId,
  memberId,
  expectedContribution,
  regularCollectedAmount,
  distributionCollectedAmount: 0,
  distributionRecoveryAmount: 0,
});

test("partial collections produce consistent totals and pending counts", () => {
  const summary = summarizeParticipantCollections([
    participant("m1", 25000),
    participant("m2", 12500),
    participant("m3", 0),
  ]);
  assert.equal(summary.expectedTotal, 75000);
  assert.equal(summary.totalCollected, 37500);
  assert.equal(summary.totalOutstanding, 37500);
  assert.equal(summary.paidMemberCount, 1);
  assert.equal(summary.pendingMemberCount, 2);
  assert.equal(summary.paidMemberCount + summary.pendingMemberCount, summary.totalMembers);
  assert.equal(summary.participants[1].collectionStatus, "PARTIAL");
  assert.equal(summary.participants[2].collectionStatus, "UNPAID");
  assert.equal(isCollectionComplete(summary), false);
});

test("full collections mark every participant paid and make the cycle ready", () => {
  const summary = summarizeParticipantCollections([
    participant("m1", 25000),
    participant("m2", 25000),
    participant("m3", 25000),
  ]);
  assert.equal(summary.totalOutstanding, 0);
  assert.equal(summary.paidMemberCount, 3);
  assert.equal(summary.pendingMemberCount, 0);
  assert.equal(isCollectionComplete(summary), true);
  assert.ok(summary.participants.every((item) => item.collectionStatus === "PAID" && item.outstandingAmount === 0));
});

test("multiple members can be paid in one collection flow", () => {
  const summary = summarizeParticipantCollections([
    participant("m1", 25000),
    participant("m2", 25000),
    participant("m3", 0),
    participant("m4", 25000),
  ]);
  assert.equal(summary.paidMemberCount, 3);
  assert.equal(summary.pendingMemberCount, 1);
  assert.equal(summary.totalCollected, 75000);
  assert.equal(summary.totalOutstanding, 25000);
});

test("duplicate collection retries use a stable key", () => {
  const first = duplicateCollectionKey({ cycleId: "c1", memberId: "m1", collectionPhase: "REGULAR_CONTRIBUTION", amount: 25000, idempotencyKey: "tap-1" });
  const retry = duplicateCollectionKey({ cycleId: "c1", memberId: "m1", collectionPhase: "REGULAR_CONTRIBUTION", amount: 25000, idempotencyKey: "tap-1" });
  const differentMember = duplicateCollectionKey({ cycleId: "c1", memberId: "m2", collectionPhase: "REGULAR_CONTRIBUTION", amount: 25000, idempotencyKey: "tap-1" });
  assert.equal(first, retry);
  assert.notEqual(first, differentMember);
});

test("winner selection is blocked until all collections are complete", () => {
  const summary = summarizeParticipantCollections([participant("m1", 25000), participant("m2", 0)]);
  assert.equal(isCollectionComplete(summary), false);
  assert.notEqual(summary.totalOutstanding, 0);
});

test("cycle 3 distribution excludes winners from cycles 1 and 2", () => {
  const excluded = getExcludedWinnerIds([
    { cycleId: "c1", memberId: "member-a" },
    { cycleId: "c2", winnerMemberId: "member-b" },
  ]);
  assert.deepEqual(excluded.sort(), ["member-a", "member-b"]);
});

test("completed history returns every completed cycle in number order", () => {
  const history = sortCompletedCycleHistory([
    { bhicNumber: 3, status: "SCHEDULED" },
    { bhicNumber: 2, status: "COMPLETED", winnerName: "Member B" },
    { bhicNumber: 1, status: "COMPLETED", winnerName: "Member A" },
  ]);
  assert.deepEqual(history.map((cycle) => [cycle.bhicNumber, cycle.winnerName]), [[1, "Member A"], [2, "Member B"]]);
});
