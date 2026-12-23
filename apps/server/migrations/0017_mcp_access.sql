CREATE TABLE "mcp_call" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"token_id" uuid NOT NULL,
	"grant_id" uuid,
	"client_name" text NOT NULL,
	"tool" text NOT NULL,
	"outcome" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_call_outcome" CHECK ("mcp_call"."outcome" in ('ok', 'tool_error', 'refused', 'rate_limited', 'error')),
	CONSTRAINT "mcp_call_tool_length" CHECK (char_length("mcp_call"."tool") between 1 and 128),
	CONSTRAINT "mcp_call_client_name_length" CHECK (char_length("mcp_call"."client_name") between 1 and 64),
	CONSTRAINT "mcp_call_duration" CHECK ("mcp_call"."duration_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "mcp_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"client_kind" text NOT NULL,
	"client_name" text NOT NULL,
	"redirect_host" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"refresh_hash" text,
	"previous_refresh_hash" text,
	"refresh_expires_at" timestamp with time zone,
	CONSTRAINT "mcp_grant_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "mcp_grant_refresh_hash_unique" UNIQUE("refresh_hash"),
	CONSTRAINT "mcp_grant_client_kind" CHECK ("mcp_grant"."client_kind" in ('cimd', 'dcr')),
	CONSTRAINT "mcp_grant_client_id_length" CHECK (char_length("mcp_grant"."client_id") <= 2048),
	CONSTRAINT "mcp_grant_client_name_length" CHECK (char_length("mcp_grant"."client_name") between 1 and 64),
	CONSTRAINT "mcp_grant_redirect_host_length" CHECK (char_length("mcp_grant"."redirect_host") between 1 and 255),
	CONSTRAINT "mcp_grant_scopes" CHECK (cardinality(scopes) between 1 and 4 and scopes <@ array['read','write','handoffs','admin']::text[])
);
--> statement-breakpoint
CREATE TABLE "member_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"grant_id" uuid,
	"name" text,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"rate_limit_per_minute" integer DEFAULT 120 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "member_token_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "member_token_kind" CHECK ("member_token"."kind" in ('personal', 'oauth')),
	CONSTRAINT "member_token_grant_by_kind" CHECK (("member_token"."kind" = 'personal') = ("member_token"."grant_id" is null)),
	CONSTRAINT "member_token_personal_name" CHECK ("member_token"."kind" <> 'personal' or "member_token"."name" is not null),
	CONSTRAINT "member_token_name_length" CHECK ("member_token"."name" is null or char_length("member_token"."name") between 1 and 80),
	CONSTRAINT "member_token_scopes" CHECK (cardinality(scopes) between 1 and 4 and scopes <@ array['read','write','handoffs','admin']::text[]),
	CONSTRAINT "member_token_rate_limit_range" CHECK ("member_token"."rate_limit_per_minute" between 1 and 6000),
	CONSTRAINT "member_token_expires_after_created" CHECK ("member_token"."expires_at" > "member_token"."created_at")
);
--> statement-breakpoint
CREATE TABLE "oauth_code" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"client_kind" text NOT NULL,
	"client_name" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scopes" text[] NOT NULL,
	"resource" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"grant_id" uuid,
	CONSTRAINT "oauth_code_challenge_length" CHECK (char_length("oauth_code"."code_challenge") = 43),
	CONSTRAINT "oauth_code_client_kind" CHECK ("oauth_code"."client_kind" in ('cimd', 'dcr')),
	CONSTRAINT "oauth_code_scopes" CHECK (cardinality(scopes) between 1 and 4 and scopes <@ array['read','write','handoffs','admin']::text[])
);
--> statement-breakpoint
-- The two checks on event and issue_activity are NOT VALID on purpose: the column is new and empty, so every old row
-- passes, and validating would scan the whole table under a lock that blocks writers. Rows written from now on are checked.
ALTER TABLE "event" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "issue_activity" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "mcp_call" ADD CONSTRAINT "mcp_call_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_grant" ADD CONSTRAINT "mcp_grant_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_token" ADD CONSTRAINT "member_token_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_token" ADD CONSTRAINT "member_token_grant_fk" FOREIGN KEY ("workspace_id","grant_id") REFERENCES "public"."mcp_grant"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_token" ADD CONSTRAINT "member_token_created_by_fk" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_code" ADD CONSTRAINT "oauth_code_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_code" ADD CONSTRAINT "oauth_code_grant_fk" FOREIGN KEY ("workspace_id","grant_id") REFERENCES "public"."mcp_grant"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_call_workspace_created_idx" ON "mcp_call" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_call_member_created_idx" ON "mcp_call" USING btree ("workspace_id","member_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_grant_member_idx" ON "mcp_grant" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "mcp_grant_previous_refresh_idx" ON "mcp_grant" USING btree ("previous_refresh_hash");--> statement-breakpoint
CREATE INDEX "member_token_member_idx" ON "member_token" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "member_token_grant_idx" ON "member_token" USING btree ("workspace_id","grant_id");--> statement-breakpoint
CREATE INDEX "oauth_code_member_idx" ON "oauth_code" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "oauth_code_grant_idx" ON "oauth_code" USING btree ("workspace_id","grant_id");--> statement-breakpoint
ALTER TABLE "event" ADD CONSTRAINT "event_client_name_length" CHECK ("event"."client_name" is null or char_length("event"."client_name") between 1 and 64) NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_activity" ADD CONSTRAINT "issue_activity_client_name_length" CHECK ("issue_activity"."client_name" is null or char_length("issue_activity"."client_name") between 1 and 64) NOT VALID;