import test from "node:test";
import assert from "node:assert/strict";
import { calculateDistributionAmounts } from "../server/modules/bhic/distribution-calculations.js";
import { getExcludedWinnerIds } from "../server/modules/bhic/collection-state.js";

test("distribution interest is calculated and rounded by the backend", () => {
  assert.deepEqual(calculateDistributionAmounts(10000, 2), { interestAmount: 200, finalAmount: 10200 });
  assert.deepEqual(calculateDistributionAmounts(100.01, 2.5), { interestAmount: 2.5, finalAmount: 102.51 });
});

test("winner IDs are excluded from distribution eligibility", () => {
  assert.deepEqual(getExcludedWinnerIds([{ memberId: "winner-1" }, { winnerMemberId: "winner-2" }]), ["winner-1", "winner-2"]);
});
