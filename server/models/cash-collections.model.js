import { getDatabase } from "../db/mongo.js";

const collection = () => getDatabase().collection("cash_collections");
export const createCollection = (item) => collection().insertOne(item);
export const findCollection = (id, cycleId) => collection().findOne({ _id: id, cycleId });
export const findIdempotentCollection = (cycleId, memberId, collectionPhase, idempotencyKey) => collection().findOne({ cycleId, memberId, collectionPhase, idempotencyKey, status: "POSTED" });
export const findDuplicateCollection = (cycleId, memberId, collectionPhase, amount) => collection().findOne({ cycleId, memberId, collectionPhase, amount, status: "POSTED" });
export const listCollections = (cycleId) => collection().find({ cycleId, status: { $ne: "CORRECTED" } }).sort({ collectedAt: 1 }).toArray();
export const correctCollection = (id, cycleId, updates) => collection().findOneAndUpdate({ _id: id, cycleId }, { $set: { ...updates, updatedAt: new Date() } }, { returnDocument: "after" });
export const ensureCollectionIndexes = () => Promise.all([
  collection().createIndex({ cycleId: 1, memberId: 1, reference: 1 }),
  collection().createIndex(
    { cycleId: 1, memberId: 1, collectionPhase: 1, idempotencyKey: 1 },
    { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
  ),
]);
