import { ObjectId } from "mongodb";
import { closeDatabase, connectDatabase } from "../server/db/mongo.js";

const apply = process.argv.includes("--apply");

const reconcile = async () => {
  const database = await connectDatabase();
  const cycles = database.collection("cycles");
  const winners = database.collection("winners");
  const members = database.collection("group_members");
  const completed = await cycles.find({ status: "COMPLETED" }).sort({ groupId: 1, bhicNumber: 1 }).toArray();
  let repaired = 0;
  let missing = 0;

  for (const cycle of completed) {
    const winner = await winners.findOne({ cycleId: cycle._id, status: { $ne: "CORRECTED" } });
    if (!winner) {
      missing += 1;
      console.log(JSON.stringify({ type: "MISSING_WINNER", cycleId: cycle._id, groupId: cycle.groupId, bhicNumber: cycle.bhicNumber }));
      continue;
    }
    const memberId = winner.memberId || winner.winnerMemberId;
    const member = memberId && ObjectId.isValid(memberId)
      ? await members.findOne({ _id: new ObjectId(memberId), groupId: cycle.groupId })
      : null;
    const updates = {
      bhicNumber: winner.bhicNumber ?? cycle.bhicNumber,
      winnerMemberId: winner.winnerMemberId || memberId,
      winnerName: winner.winnerName || member?.fullName || null,
      completedAt: winner.completedAt || cycle.completedAt || null,
    };
    const changed = Object.entries(updates).some(([key, value]) => String(winner[key] ?? "") !== String(value ?? ""));
    if (!changed) continue;
    repaired += 1;
    console.log(JSON.stringify({ type: apply ? "REPAIRED" : "WOULD_REPAIR", cycleId: cycle._id, updates }));
    if (apply) await winners.updateOne({ _id: winner._id }, { $set: { ...updates, updatedAt: new Date() } });
  }

  console.log(`${apply ? "Applied" : "Dry run"}: ${repaired} winner record(s), ${missing} completed cycle(s) missing a winner`);
  if (!apply) console.log("No financial or winner records were changed. Re-run with --apply to backfill only resolvable winner metadata.");
};

try {
  await reconcile();
} finally {
  await closeDatabase();
}
