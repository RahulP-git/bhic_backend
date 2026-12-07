import { closeDatabase, connectDatabase } from "../server/db/mongo.js";
import { ObjectId } from "mongodb";

// Safe by default: inspect legacy cycle records first. Use --apply only after
// reviewing the report, optionally narrowed with --group=<id> or --cycle=<id>.
const apply = process.argv.includes("--apply");
const groupArg = process.argv.find((value) => value.startsWith("--group="))?.slice(8);
const cycleArg = process.argv.find((value) => value.startsWith("--cycle="))?.slice(8);

const isObjectId = (value) => /^[a-f\d]{24}$/i.test(value || "");
const filterId = (value, name) => {
  if (!value) return null;
  if (!isObjectId(value)) throw new Error(`${name} must be a 24-character Mongo ObjectId`);
  return value;
};

const reconcile = async () => {
  const database = await connectDatabase();
  const cycles = database.collection("cycles");
  const winners = database.collection("winners");
  const distributions = database.collection("distributions");
  const groupId = filterId(groupArg, "--group");
  const cycleId = filterId(cycleArg, "--cycle");
  const query = {};
  if (cycleId) query._id = new ObjectId(cycleId);
  if (groupId) query.groupId = new ObjectId(groupId);

  const allCycles = await cycles.find(query).sort({ groupId: 1, bhicNumber: 1 }).toArray();
  const findings = [];
  for (const cycle of allCycles) {
    const winner = await winners.findOne({ cycleId: cycle._id, status: { $ne: "CORRECTED" } });
    if (!winner) continue;
    const distribution = await distributions.findOne({ cycleId: cycle._id, status: "PUBLISHED" });
    const next = await cycles.findOne({ groupId: cycle.groupId, bhicNumber: cycle.bhicNumber + 1 });
    const hasExplicitDecision = ["DISTRIBUTE_REMAINING", "START_NEXT_CYCLE", "HISTORICAL_ENTRY"].includes(cycle.completionDecision);
    if (cycle.status === "COMPLETED" && !hasExplicitDecision) {
      findings.push({
        type: "COMPLETED_WITHOUT_DECISION",
        cycleId: cycle._id,
        bhicNumber: cycle.bhicNumber,
        suggestedStatus: distribution ? "DISTRIBUTION_PUBLISHED" : "DISTRIBUTION_PENDING",
        action: "REVIEW_REQUIRED",
      });
      continue;
    }
    if (cycle.status === "COMPLETED" && cycle.completionDecision === "START_NEXT_CYCLE" && next?.status === "COLLECTING_CONTRIBUTIONS" && next.previousCycleId?.toString() !== cycle._id.toString()) {
      const finding = { type: "NEXT_CYCLE_LINK_MISMATCH", cycleId: cycle._id, nextCycleId: next._id, action: apply ? "REPAIRED" : "SAFE_REPAIR_AVAILABLE" };
      findings.push(finding);
      if (apply) await cycles.updateOne({ _id: next._id }, { $set: { previousCycleId: cycle._id, updatedAt: new Date() } });
    }
    if (cycle.status === "DISTRIBUTION_PENDING" && cycle.completionDecision === "DISTRIBUTE_REMAINING" && !distribution) {
      findings.push({ type: "DISTRIBUTION_DECISION_WITHOUT_DRAFT", cycleId: cycle._id, action: "REVIEW_REQUIRED" });
    }
  }

  console.log(`${apply ? "Applying safe deterministic repairs" : "Dry run only"}; inspected ${allCycles.length} cycle(s)`);
  for (const finding of findings) console.log(JSON.stringify(finding));
  if (apply) console.log("Only deterministic next-cycle link repairs were applied; ambiguous financial states still require a manager decision.");
  else console.log("No writes performed. Re-run with --apply only after reviewing findings; this utility intentionally refuses ambiguous financial repairs.");
};

try {
  await reconcile();
} finally {
  await closeDatabase();
}
