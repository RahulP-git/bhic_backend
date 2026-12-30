import { connectDatabase, closeDatabase } from "../server/db/mongo.js";

// Run once against an existing database. The script is intentionally idempotent:
// it normalizes legacy amount names and adds the constraints required by the
// distribution API without changing monetary values.
const db = await connectDatabase();
const distributions = db.collection("distributions");
const items = db.collection("distribution_items");
const now = new Date();

for await (const distribution of distributions.find({})) {
  const timezone = distribution.timezone || "Asia/Kolkata";
  const createdAt = distribution.createdAt || distribution.publishedAt || now;
  const date = createdAt.toLocaleDateString("en-CA", { timeZone: timezone });
  const time = createdAt.toLocaleTimeString("en-GB", { timeZone: timezone, hour12: false, hour: "2-digit", minute: "2-digit" });
  await distributions.updateOne({ _id: distribution._id }, { $set: { timezone, distributionDate: distribution.distributionDate || date, distributionTime: distribution.distributionTime || time, createdAt, updatedAt: distribution.updatedAt || createdAt } });
}

await items.updateMany({}, [{ $set: {
  baseAmount: { $ifNull: ["$baseAmount", { $ifNull: ["$amount", 0] }] },
  finalAmount: { $ifNull: ["$finalAmount", { $ifNull: ["$totalAmount", 0] }] },
  interestAmount: { $ifNull: ["$interestAmount", 0] },
  interestRate: { $ifNull: ["$interestRate", 0] },
  status: { $ifNull: ["$status", "DRAFT"] },
  updatedAt: { $ifNull: ["$updatedAt", now] },
} }]);

await distributions.createIndex({ cycleId: 1 }, { unique: true });
await items.createIndex({ distributionId: 1, memberId: 1 }, { unique: true });
await items.createIndex({ cycleId: 1, memberId: 1 });
await items.createIndex({ ledgerEntryId: 1 }, { sparse: true });
console.log("Distribution schema migration completed");
await closeDatabase();
