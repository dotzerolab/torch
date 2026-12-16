ALTER TABLE "member" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
-- Everyone who has a session or a used sign-in link on file has signed in: their first sign-in is the earliest of the
-- rows still kept. Older proof may already be cleaned up; those people stay "not activated" until they sign in again.
-- Rollback: ALTER TABLE "member" DROP COLUMN "activated_at"; (nothing else reads it before this change ships).
UPDATE "member" AS m
SET "activated_at" = proof.first_at
FROM (
	SELECT "workspace_id", "member_id", min(at) AS first_at
	FROM (
		SELECT "workspace_id", "member_id", "created_at" AS at FROM "session"
		UNION ALL
		SELECT "workspace_id", "member_id", "used_at" AS at FROM "login_token" WHERE "used_at" IS NOT NULL
	) AS rows
	GROUP BY "workspace_id", "member_id"
) AS proof
WHERE m."workspace_id" = proof."workspace_id" AND m."id" = proof."member_id" AND m."kind" = 'person';
