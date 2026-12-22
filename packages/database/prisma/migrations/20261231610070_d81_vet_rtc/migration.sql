-- D-81 P4: in-app VOICE / VIDEO calls (Agora). Sessions, participants and the webhook log.
CREATE TYPE "RtcMode" AS ENUM ('VOICE', 'VIDEO');
CREATE TYPE "RtcSessionStatus" AS ENUM ('RINGING', 'CONNECTED', 'ENDED', 'MISSED', 'DECLINED', 'BUSY', 'CANCELLED', 'FAILED');
CREATE TYPE "RtcParticipantState" AS ENUM ('RINGING', 'JOINED', 'LEFT');

CREATE TABLE "vet_rtc_sessions" (
  "id" UUID NOT NULL,
  "consultationId" UUID NOT NULL,
  "mode" "RtcMode" NOT NULL,
  "channel" VARCHAR(40) NOT NULL,
  "status" "RtcSessionStatus" NOT NULL DEFAULT 'RINGING',
  "callerUserId" UUID NOT NULL,
  "callerRole" "VetActorType" NOT NULL,
  "calleeUserId" UUID NOT NULL,
  "ringExpiresAt" TIMESTAMP(3) NOT NULL,
  "answeredAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "connectedSec" INTEGER NOT NULL DEFAULT 0,
  "endReason" VARCHAR(40),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vet_rtc_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "vet_rtc_sessions_channel_key" ON "vet_rtc_sessions" ("channel");
-- One live session per consult (a second ring joins it: glare).
CREATE UNIQUE INDEX "vet_rtc_sessions_one_live_per_consult" ON "vet_rtc_sessions" ("consultationId")
  WHERE "status" IN ('RINGING', 'CONNECTED');

CREATE TABLE "vet_rtc_participants" (
  "id" UUID NOT NULL,
  "sessionId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "role" "VetActorType" NOT NULL,
  "uid" INTEGER NOT NULL,
  "state" "RtcParticipantState" NOT NULL,
  "joinedAt" TIMESTAMP(3),
  "leftAt" TIMESTAMP(3),
  "joinFailures" INTEGER NOT NULL DEFAULT 0,
  "setupMs" INTEGER,
  "pstnFallback" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vet_rtc_participants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vet_rtc_participants_uid_range" CHECK ("uid" > 0)
);
CREATE UNIQUE INDEX "vet_rtc_participants_sessionId_userId_key" ON "vet_rtc_participants" ("sessionId", "userId");
CREATE UNIQUE INDEX "vet_rtc_participants_sessionId_uid_key" ON "vet_rtc_participants" ("sessionId", "uid");
-- One live call per user: a ring to someone already ringing or talking fails (409 PEER_BUSY).
CREATE UNIQUE INDEX "vet_rtc_participants_one_live_per_user" ON "vet_rtc_participants" ("userId")
  WHERE "state" IN ('RINGING', 'JOINED');

CREATE TABLE "vet_rtc_webhook_events" (
  "id" UUID NOT NULL,
  "noticeId" VARCHAR(80) NOT NULL,
  "eventType" INTEGER NOT NULL,
  "channel" VARCHAR(40) NOT NULL,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vet_rtc_webhook_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "vet_rtc_webhook_events_noticeId_key" ON "vet_rtc_webhook_events" ("noticeId");
