CREATE TYPE "public"."project_health" AS ENUM('on_track', 'at_risk', 'off_track');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('backlog', 'planned', 'started', 'paused', 'completed', 'canceled');--> statement-breakpoint
CREATE TABLE "cycle" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"name" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cycle_team_number_unique" UNIQUE("team_id","number"),
	CONSTRAINT "cycle_team_starts_unique" UNIQUE("team_id","starts_at"),
	CONSTRAINT "cycle_team_id_unique" UNIQUE("team_id","id"),
	CONSTRAINT "cycle_workspace_team_id_unique" UNIQUE("workspace_id","team_id","id"),
	CONSTRAINT "cycle_window_order" CHECK ("cycle"."ends_at" > "cycle"."starts_at"),
	CONSTRAINT "cycle_name_length" CHECK ("cycle"."name" is null or char_length("cycle"."name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "cycle_day" (
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"cycle_id" uuid NOT NULL,
	"day" date NOT NULL,
	"scope_count" integer DEFAULT 0 NOT NULL,
	"scope_points" integer DEFAULT 0 NOT NULL,
	"completed_count" integer DEFAULT 0 NOT NULL,
	"completed_points" integer DEFAULT 0 NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cycle_day_cycle_id_day_pk" PRIMARY KEY("cycle_id","day")
);
--> statement-breakpoint
CREATE TABLE "initiative" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"owner_id" uuid,
	"target_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "initiative_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "initiative_name_length" CHECK (char_length("initiative"."name") between 1 and 120),
	CONSTRAINT "initiative_description_length" CHECK (char_length("initiative"."description") <= 10000)
);
--> statement-breakpoint
CREATE TABLE "initiative_project" (
	"workspace_id" uuid NOT NULL,
	"initiative_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	CONSTRAINT "initiative_project_initiative_id_project_id_pk" PRIMARY KEY("initiative_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"icon" text,
	"summary" text DEFAULT '' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"lead_id" uuid,
	"status" "project_status" DEFAULT 'backlog' NOT NULL,
	"start_date" date,
	"target_date" date,
	"health" "project_health",
	"health_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "project_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "project_name_length" CHECK (char_length("project"."name") between 1 and 120),
	CONSTRAINT "project_icon_length" CHECK ("project"."icon" is null or char_length("project"."icon") <= 32),
	CONSTRAINT "project_summary_length" CHECK (char_length("project"."summary") <= 255),
	CONSTRAINT "project_content_length" CHECK (char_length("project"."content") <= 100000),
	CONSTRAINT "project_dates_order" CHECK ("project"."target_date" is null or "project"."start_date" is null or "project"."target_date" >= "project"."start_date")
);
--> statement-breakpoint
CREATE TABLE "project_member" (
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	CONSTRAINT "project_member_project_id_member_id_pk" PRIMARY KEY("project_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "project_milestone" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"target_date" date,
	"sort_order" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_milestone_project_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "project_milestone_name_length" CHECK (char_length("project_milestone"."name") between 1 and 120),
	CONSTRAINT "project_milestone_description_length" CHECK (char_length("project_milestone"."description") <= 10000)
);
--> statement-breakpoint
CREATE TABLE "project_team" (
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	CONSTRAINT "project_team_project_id_team_id_pk" PRIMARY KEY("project_id","team_id")
);
--> statement-breakpoint
CREATE TABLE "project_update" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"health" "project_health" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "project_update_body_length" CHECK (char_length("project_update"."body") <= 20000)
);
--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "issue" ADD COLUMN "cycle_id" uuid;--> statement-breakpoint
ALTER TABLE "issue" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "issue" ADD COLUMN "project_milestone_id" uuid;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "cycles_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "cycle_weeks" smallint DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "cycle_start_weekday" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "cycle_start_minute" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "cycle_upcoming" smallint DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "triage_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "estimate_scale" text DEFAULT 'fibonacci' NOT NULL;--> statement-breakpoint
ALTER TABLE "cycle" ADD CONSTRAINT "cycle_team_fk" FOREIGN KEY ("workspace_id","team_id") REFERENCES "public"."team"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cycle_day" ADD CONSTRAINT "cycle_day_cycle_fk" FOREIGN KEY ("workspace_id","team_id","cycle_id") REFERENCES "public"."cycle"("workspace_id","team_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative" ADD CONSTRAINT "initiative_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative" ADD CONSTRAINT "initiative_owner_fk" FOREIGN KEY ("workspace_id","owner_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative_project" ADD CONSTRAINT "initiative_project_initiative_fk" FOREIGN KEY ("workspace_id","initiative_id") REFERENCES "public"."initiative"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative_project" ADD CONSTRAINT "initiative_project_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_lead_fk" FOREIGN KEY ("workspace_id","lead_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_created_by_fk" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_milestone" ADD CONSTRAINT "project_milestone_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_team" ADD CONSTRAINT "project_team_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_team" ADD CONSTRAINT "project_team_team_fk" FOREIGN KEY ("workspace_id","team_id") REFERENCES "public"."team"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_update" ADD CONSTRAINT "project_update_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_update" ADD CONSTRAINT "project_update_author_fk" FOREIGN KEY ("workspace_id","author_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cycle_team_open_idx" ON "cycle" USING btree ("team_id","ends_at") WHERE "cycle"."completed_at" is null;--> statement-breakpoint
CREATE INDEX "initiative_project_project_idx" ON "initiative_project" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_workspace_updated_idx" ON "project" USING btree ("workspace_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "project_team_team_idx" ON "project_team" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "project_update_project_created_idx" ON "project_update" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue" ADD CONSTRAINT "issue_cycle_fk" FOREIGN KEY ("team_id","cycle_id") REFERENCES "public"."cycle"("team_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue" ADD CONSTRAINT "issue_project_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."project"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Deleting a milestone clears only the milestone column of its issues; they keep their project. The column list of SET NULL
-- (PostgreSQL 15 and later) is what keeps project_id: a plain SET NULL would clear both columns of the key.
ALTER TABLE "issue" ADD CONSTRAINT "issue_milestone_fk" FOREIGN KEY ("project_id","project_milestone_id") REFERENCES "public"."project_milestone"("project_id","id") ON DELETE set null ("project_milestone_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_project_idx" ON "document" USING btree ("project_id") WHERE "document"."project_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_cycle_idx" ON "issue" USING btree ("cycle_id") WHERE "issue"."cycle_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_project_idx" ON "issue" USING btree ("project_id") WHERE "issue"."project_id" is not null;--> statement-breakpoint
ALTER TABLE "issue" ADD CONSTRAINT "issue_milestone_needs_project" CHECK ("issue"."project_milestone_id" is null or "issue"."project_id" is not null);--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_cycle_weeks_range" CHECK ("team"."cycle_weeks" between 1 and 8);--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_cycle_start_weekday_range" CHECK ("team"."cycle_start_weekday" between 1 and 7);--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_cycle_start_minute_range" CHECK ("team"."cycle_start_minute" between 0 and 1439);--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_cycle_upcoming_range" CHECK ("team"."cycle_upcoming" between 1 and 6);--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_estimate_scale_known" CHECK ("team"."estimate_scale" in ('off', 'linear', 'fibonacci', 'exponential'));