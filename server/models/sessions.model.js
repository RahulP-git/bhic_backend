import { getDatabase } from "../db/mongo.js";

const collection = () => getDatabase().collection("sessions");

export const createSession = (session) => collection().insertOne(session);
export const findActiveSession = (accessTokenHash) => collection().findOne({
  accessTokenHash,
  revokedAt: { $exists: false },
  expiresAt: { $gt: new Date() },
});
export const findRefreshSession = async (refreshTokenHash, gracePeriodMs = 300000) => {
  const now = new Date();
  const graceStart = new Date(now.getTime() - gracePeriodMs);
  return collection().findOne({
    revokedAt: { $exists: false },
    $or: [
      {
        refreshTokenHash,
        refreshExpiresAt: { $gt: now },
      },
      {
        previousRefreshTokenHash: refreshTokenHash,
        previousRefreshExpiresAt: { $gt: graceStart },
      },
    ],
  });
};
export const rotateSession = (sessionId, updates) => {
  return collection().updateOne(
    { _id: sessionId },
    [
      { $set: {
        ...updates,
        previousRefreshTokenHash: "$refreshTokenHash",
        previousRefreshExpiresAt: "$refreshExpiresAt",
      }}
    ]
  );
};
export const revokeSession = (accessTokenHash) => collection().updateOne(
  { accessTokenHash, revokedAt: { $exists: false } },
  { $set: { revokedAt: new Date() } },
);

export const ensureSessionIndexes = async () => {
  // Older deployments incorrectly used the short-lived access-token expiry
  // for the TTL index. That deleted the complete session document after 15
  // minutes, making the long-lived refresh token unusable. Remove that index
  // during startup before creating the refresh-token TTL index.
  try {
    await collection().dropIndex("expiresAt_1");
  } catch (error) {
    if (error?.codeName !== "IndexNotFound" && error?.code !== 27) throw error;
  }

  return Promise.all([
    collection().createIndex({ accessTokenHash: 1 }, { unique: true }),
    collection().createIndex({ refreshTokenHash: 1 }),
    collection().createIndex({ previousRefreshTokenHash: 1 }),
    collection().createIndex({ refreshExpiresAt: 1 }, { expireAfterSeconds: 0 }),
    collection().createIndex({ userId: 1 }),
  ]);
};
