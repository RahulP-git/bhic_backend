import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { AppError } from "../../common/errors.js";
import { createOtpHash, hashValue, randomToken } from "../../common/security.js";
import { normalizeEmail, normalizeMobileNumber, requireString } from "../../common/validation.js";
import {
  createChallenge,
  findChallenge,
  updateChallenge,
} from "../../models/auth-challenges.model.js";
import {
  createUser,
  findUserByEmail,
  findUserByMobile,
  findUserById,
  updateUserAfterLogin,
  updateUserProfile,
} from "../../models/users.model.js";
import {
  createSession,
  findRefreshSession,
  revokeSession,
  rotateSession,
} from "../../models/sessions.model.js";
import { countGroups } from "../../models/groups.model.js";
import { writeAuditLog } from "../../models/audit-logs.model.js";

const log = (message, meta = {}) => {
  console.log(`[AUTH] ${message} ${JSON.stringify(meta)}`);
};

const getUserForLogin = async (mobileNumber) => {
  const existingUser = await findUserByMobile(mobileNumber);
  if (existingUser) return existingUser;
  return createUser({ mobileNumber });
};

const profileState = async (user) => {
  const groupCount = await countGroups(user._id, {});
  const emailVerified = Boolean(user.email && user.emailVerifiedAt);
  const nameCompleted = Boolean(user.managerName && user.managerName.trim());
  const addressCompleted = Boolean(user.address);
  const onboardingCompleted = emailVerified && nameCompleted && addressCompleted;
  return {
    onboardingCompleted,
    hasGroups: groupCount > 0,
    nextStep: !user.email
      ? "EMAIL"
      : !user.emailVerifiedAt
        ? "EMAIL_OTP"
        : !nameCompleted
          ? "FULL_NAME"
          : !addressCompleted ? "ADDRESS" : "HOME",
  };
};

export const publicUser = async (user) => ({
  id: user._id.toString(),
  managerName: user.managerName,
  fullName: user.managerName,
  mobileNumber: user.mobileNumber,
  email: user.email || null,
  emailVerifiedAt: user.emailVerifiedAt || null,
  address: user.address || null,
  mobileVerifiedAt: user.mobileVerifiedAt || null,
  role: user.role,
  status: user.status,
  preferences: user.preferences || {},
  createdAt: user.createdAt || null,
  updatedAt: user.updatedAt || null,
  ...(await profileState(user)),
});

const createAuthenticatedSession = async (user, deviceId, requestId, action = "MANAGER_LOGIN") => {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const now = new Date();
  await createSession({
    userId: user._id,
    deviceId,
    accessTokenHash: hashValue(accessToken),
    refreshTokenHash: hashValue(refreshToken),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + env.accessTokenTtlMs),
    refreshExpiresAt: new Date(now.getTime() + env.refreshTokenTtlMs),
    createdAt: now,
  });
  await writeAuditLog({ actorType: "MANAGER", actorId: user._id, action, entityType: "USER", entityId: user._id, requestId });
  return {
    accessToken,
    refreshToken,
    expiresIn: Math.floor(env.accessTokenTtlMs / 1000),
    expiresAt: new Date(now.getTime() + env.accessTokenTtlMs).toISOString(),
    refreshTokenExpiresAt: new Date(now.getTime() + env.refreshTokenTtlMs).toISOString(),
    user: await publicUser(user),
  };
};

export const requestOtp = async ({ mobileNumber, deviceId, requestId }) => {
  const normalizedMobile = normalizeMobileNumber(mobileNumber);
  const normalizedDeviceId = deviceId
    ? requireString(deviceId, "deviceId", { min: 1, max: 255 })
    : undefined;
  const challengeId = crypto.randomUUID();
  const otp = env.debugOtpEnabled ? env.debugOtp : String(crypto.randomInt(100000, 1000000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.otpTtlMs);

  await createChallenge({
    challengeId,
    mobileNumber: normalizedMobile,
    otpHash: createOtpHash(otp),
    attemptCount: 0,
    deviceId: normalizedDeviceId,
    expiresAt,
    createdAt: now,
    requestId,
  });

  if (env.debugOtpEnabled) {
    log("OTP_DEBUG", { challengeId, mobileNumber: normalizedMobile, otp });
  } else {
    log("OTP_SENT", { challengeId, mobileNumber: normalizedMobile });
  }
  return {
    challengeId,
    expiresAt: expiresAt.toISOString(),
    ...(env.debugOtpEnabled ? { debugOtp: otp } : {}),
  };
};

export const verifyOtp = async ({ challengeId, otp, deviceId, requestId }) => {
  const normalizedChallengeId = requireString(challengeId, "challengeId", { min: 10, max: 100 });
  const normalizedOtp = requireString(otp, "otp", { min: 6, max: 6 });
  if (!/^\d{6}$/.test(normalizedOtp)) {
    throw new AppError("VALIDATION_ERROR", "otp must contain exactly 6 digits", 400);
  }

  const challenge = await findChallenge(normalizedChallengeId);
  if (!challenge) throw new AppError("AUTH_REQUIRED", "OTP challenge is invalid", 401);
  if (challenge.consumedAt) throw new AppError("AUTH_REQUIRED", "OTP challenge has already been used", 401);
  if (challenge.expiresAt <= new Date()) throw new AppError("AUTH_EXPIRED", "OTP challenge has expired", 401);
  if (challenge.attemptCount >= env.otpMaxAttempts) {
    throw new AppError("RATE_LIMITED", "OTP attempt limit exceeded", 429);
  }

  if (hashValue(normalizedOtp) !== challenge.otpHash) {
    await updateChallenge(normalizedChallengeId, { attemptCount: challenge.attemptCount + 1 });
    log("OTP_INVALID", { challengeId, attemptCount: challenge.attemptCount + 1 });
    throw new AppError("AUTH_REQUIRED", "OTP is invalid", 401);
  }

  const user = await getUserForLogin(challenge.mobileNumber);
  const updatedUser = await updateUserAfterLogin(user._id);
  const now = new Date();
  await updateChallenge(normalizedChallengeId, { consumedAt: now, verifiedAt: now });

  log("LOGIN_SUCCESS", { userId: updatedUser._id.toString(), deviceId });
  return createAuthenticatedSession(updatedUser, deviceId || challenge.deviceId, requestId);
};

export const requestEmailOtp = async ({ userId, email, requestId }) => {
  const normalizedEmail = normalizeEmail(email);
  const user = await findUserById(userId);
  if (!user) throw new AppError("AUTH_REQUIRED", "User not found", 401);
  const emailOwner = await findUserByEmail(normalizedEmail);
  if (emailOwner && emailOwner._id.toString() !== userId.toString()) {
    throw new AppError("CONFLICT", "Email address is already in use", 409);
  }

  const challengeId = crypto.randomUUID();
  const otp = env.debugOtpEnabled ? env.debugOtp : String(crypto.randomInt(100000, 1000000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.otpTtlMs);
  await createChallenge({
    challengeId,
    type: "EMAIL",
    userId,
    email: normalizedEmail,
    otpHash: createOtpHash(otp),
    attemptCount: 0,
    expiresAt,
    createdAt: now,
    requestId,
  });
  if (env.debugOtpEnabled) console.log(`[EMAIL OTP DEBUG] otp=${otp}`);
  return { challengeId, expiresAt: expiresAt.toISOString(), ...(env.debugOtpEnabled ? { debugOtp: otp } : {}) };
};

export const verifyEmailOtp = async ({ userId, challengeId, otp }) => {
  const normalizedChallengeId = requireString(challengeId, "challengeId", { min: 10, max: 100 });
  const normalizedOtp = requireString(otp, "otp", { min: 6, max: 6 });
  if (!/^\d{6}$/.test(normalizedOtp)) throw new AppError("VALIDATION_ERROR", "otp must contain exactly 6 digits", 400);
  const challenge = await findChallenge(normalizedChallengeId);
  if (!challenge || challenge.type !== "EMAIL" || challenge.userId.toString() !== userId.toString()) throw new AppError("AUTH_REQUIRED", "Email OTP challenge is invalid", 401);
  if (challenge.consumedAt) throw new AppError("AUTH_REQUIRED", "OTP challenge has already been used", 401);
  if (challenge.expiresAt <= new Date()) throw new AppError("AUTH_EXPIRED", "OTP challenge has expired", 401);
  if (challenge.attemptCount >= env.otpMaxAttempts) throw new AppError("RATE_LIMITED", "OTP attempt limit exceeded", 429);
  if (hashValue(normalizedOtp) !== challenge.otpHash) {
    await updateChallenge(normalizedChallengeId, { attemptCount: challenge.attemptCount + 1 });
    throw new AppError("AUTH_REQUIRED", "OTP is invalid", 401);
  }
  const now = new Date();
  await updateChallenge(normalizedChallengeId, { consumedAt: now, verifiedAt: now });
  const user = await updateUserProfile(userId, { email: challenge.email, emailVerifiedAt: now });
  return { user: await publicUser(user) };
};

export const requestEmailLoginOtp = async ({ email, deviceId, requestId }) => {
  const normalizedEmail = normalizeEmail(email);
  const user = await findUserByEmail(normalizedEmail);
  if (!user) throw new AppError("AUTH_REQUIRED", "No registered account found for this email", 401);
  const challengeId = crypto.randomUUID();
  const otp = env.debugOtpEnabled ? env.debugOtp : String(crypto.randomInt(100000, 1000000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.otpTtlMs);
  await createChallenge({
    challengeId,
    type: "EMAIL_LOGIN",
    userId: user._id,
    email: normalizedEmail,
    deviceId: deviceId || undefined,
    otpHash: createOtpHash(otp),
    attemptCount: 0,
    expiresAt,
    createdAt: now,
    requestId,
  });
  if (env.debugOtpEnabled) console.log(`[EMAIL LOGIN OTP DEBUG] otp=${otp}`);
  return { challengeId, expiresAt: expiresAt.toISOString(), ...(env.debugOtpEnabled ? { debugOtp: otp } : {}) };
};

export const verifyEmailLoginOtp = async ({ challengeId, otp, deviceId, requestId }) => {
  const normalizedChallengeId = requireString(challengeId, "challengeId", { min: 10, max: 100 });
  const normalizedOtp = requireString(otp, "otp", { min: 6, max: 6 });
  if (!/^\d{6}$/.test(normalizedOtp)) throw new AppError("VALIDATION_ERROR", "otp must contain exactly 6 digits", 400);
  const challenge = await findChallenge(normalizedChallengeId);
  if (!challenge || challenge.type !== "EMAIL_LOGIN" || !challenge.userId) throw new AppError("AUTH_REQUIRED", "Email login OTP challenge is invalid", 401);
  if (challenge.consumedAt) throw new AppError("AUTH_REQUIRED", "OTP challenge has already been used", 401);
  if (challenge.expiresAt <= new Date()) throw new AppError("AUTH_EXPIRED", "OTP challenge has expired", 401);
  if (challenge.attemptCount >= env.otpMaxAttempts) throw new AppError("RATE_LIMITED", "OTP attempt limit exceeded", 429);
  if (hashValue(normalizedOtp) !== challenge.otpHash) {
    await updateChallenge(normalizedChallengeId, { attemptCount: challenge.attemptCount + 1 });
    throw new AppError("AUTH_REQUIRED", "OTP is invalid", 401);
  }
  await updateChallenge(normalizedChallengeId, { consumedAt: new Date(), verifiedAt: new Date() });
  const user = await findUserById(challenge.userId);
  if (!user || user.status !== "ACTIVE" || user.role !== "MANAGER") throw new AppError("FORBIDDEN", "Manager access is required", 403);
  return createAuthenticatedSession(user, deviceId || challenge.deviceId, requestId, "MANAGER_EMAIL_LOGIN");
};

export const refreshSession = async (refreshToken, requestId) => {
  const hashedToken = hashValue(refreshToken);
  log("REFRESH_ATTEMPT", { requestId, tokenPrefix: hashedToken.substring(0, 16) });

  const session = await findRefreshSession(hashedToken);
  if (!session) {
    log("REFRESH_FAILED", { requestId, reason: "session_not_found_or_expired" });
    throw new AppError("AUTH_EXPIRED", "Refresh token is invalid or expired", 401);
  }

  log("REFRESH_FOUND", { requestId, userId: session.userId.toString(), rotated: Boolean(session.previousRefreshTokenHash) });

  const accessToken = randomToken();
  const nextRefreshToken = randomToken();
  const now = new Date();
  await rotateSession(session._id, {
    accessTokenHash: hashValue(accessToken),
    refreshTokenHash: hashValue(nextRefreshToken),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + env.accessTokenTtlMs),
    refreshExpiresAt: new Date(now.getTime() + env.refreshTokenTtlMs),
  });
  log("REFRESH_ROTATED", { requestId, userId: session.userId.toString() });

  return {
    accessToken,
    refreshToken: nextRefreshToken,
    expiresIn: Math.floor(env.accessTokenTtlMs / 1000),
    expiresAt: new Date(now.getTime() + env.accessTokenTtlMs).toISOString(),
    refreshTokenExpiresAt: new Date(now.getTime() + env.refreshTokenTtlMs).toISOString(),
    user: await publicUser(await findUserById(session.userId)),
    requestId,
  };
};

export const logout = async (accessToken, requestId, userId) => {
  await revokeSession(hashValue(accessToken));
  await writeAuditLog({
    actorType: "MANAGER",
    actorId: userId,
    action: "MANAGER_LOGOUT",
    entityType: "USER",
    entityId: userId,
    requestId,
  });
  log("LOGOUT_SUCCESS", { requestId, userId });
};
