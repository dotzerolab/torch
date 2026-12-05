CREATE TYPE "public"."member_kind" AS ENUM('person', 'service');--> statement-breakpoint
CREATE TABLE "service_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"rate_limit_per_minute" integer DEFAULT 300 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "service_token_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "service_token_name_length" CHECK (char_length("service_token"."name") between 1 and 80),
	CONSTRAINT "service_token_rate_limit_range" CHECK ("service_token"."rate_limit_per_minute" between 1 and 6000)
);
--> statement-breakpoint
ALTER TABLE "member" ADD COLUMN "kind" "member_kind" DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "service_token" ADD CONSTRAINT "service_token_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_token" ADD CONSTRAINT "service_token_created_by_fk" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_token_member_idx" ON "service_token" USING btree ("workspace_id","member_id");--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_service_is_guest" CHECK ("member"."kind" = 'person' or "member"."role" = 'guest');--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_service_email" CHECK ("member"."kind" = 'person' or "member"."email" like '%@service.invalid');