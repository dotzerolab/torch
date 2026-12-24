CREATE TABLE "embedded_file" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"file_name" text,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"size_bytes" bigint,
	"storage_key" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "embedded_file_owner_source_unique" UNIQUE("workspace_id","owner_type","owner_id","source_key"),
	CONSTRAINT "embedded_file_owner_type_known" CHECK ("embedded_file"."owner_type" in ('issue', 'document', 'project', 'project_update', 'initiative')),
	CONSTRAINT "embedded_file_status_known" CHECK ("embedded_file"."status" in ('pending', 'ready', 'failed')),
	CONSTRAINT "embedded_file_source_key_host" CHECK ("embedded_file"."source_key" ~ '^(https://uploads\.linear\.app/|text:)'),
	CONSTRAINT "embedded_file_size_range" CHECK ("embedded_file"."size_bytes" is null or "embedded_file"."size_bytes" >= 0),
	CONSTRAINT "embedded_file_error_code_length" CHECK (char_length("embedded_file"."error_code") <= 64),
	CONSTRAINT "embedded_file_ready_complete" CHECK ("embedded_file"."status" <> 'ready' or ("embedded_file"."file_name" is not null and "embedded_file"."size_bytes" is not null and "embedded_file"."storage_key" is not null))
);
--> statement-breakpoint
CREATE TABLE "import_connection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source" text NOT NULL,
	"org_id" text NOT NULL,
	"org_name" text NOT NULL,
	"org_url_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"key_owner_name" text NOT NULL,
	"key_ciphertext" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "import_connection_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "import_connection_source_known" CHECK ("import_connection"."source" in ('linear')),
	CONSTRAINT "import_connection_text_length" CHECK (char_length("import_connection"."org_name") <= 200 and char_length("import_connection"."key_owner_name") <= 200)
);
--> statement-breakpoint
CREATE TABLE "import_item" (
	"workspace_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"team_external_id" text,
	"parent_external_id" text,
	"payload" jsonb NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "import_item_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	CONSTRAINT "import_item_run_id_kind_external_id_pk" PRIMARY KEY("run_id","kind","external_id"),
	CONSTRAINT "import_item_kind_known" CHECK ("import_item"."kind" in ('user', 'team', 'state', 'label', 'cycle', 'project', 'milestone', 'project_update', 'initiative', 'document', 'issue', 'relation', 'comment', 'link', 'view', 'template', 'membership', 'initiative_project', 'initiative_update'))
);
--> statement-breakpoint
CREATE TABLE "import_note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"code" text NOT NULL,
	"severity" text NOT NULL,
	"kind" text,
	"team_external_id" text,
	"identifier" text,
	"url" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_note_severity_known" CHECK ("import_note"."severity" in ('blocker', 'warning', 'info')),
	CONSTRAINT "import_note_code_length" CHECK (char_length("import_note"."code") between 1 and 64),
	CONSTRAINT "import_note_kind_known" CHECK ("import_note"."kind" is null or "import_note"."kind" in ('user', 'team', 'state', 'label', 'cycle', 'project', 'milestone', 'project_update', 'initiative', 'document', 'issue', 'relation', 'comment', 'link', 'view', 'template'))
);
--> statement-breakpoint
CREATE TABLE "import_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"phase" text DEFAULT 'fetch' NOT NULL,
	"position" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"options" jsonb NOT NULL,
	"options_hash" text NOT NULL,
	"dry_run_id" uuid,
	"progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"summary" jsonb,
	"started_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "import_run_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "import_run_kind_known" CHECK ("import_run"."kind" in ('dry_run', 'import')),
	CONSTRAINT "import_run_status_known" CHECK ("import_run"."status" in ('queued', 'running', 'paused', 'done', 'failed', 'canceled')),
	CONSTRAINT "import_run_phase_known" CHECK ("import_run"."phase" in ('fetch', 'plan', 'write', 'publish', 'files', 'close')),
	CONSTRAINT "import_run_error_code_length" CHECK (char_length("import_run"."error_code") <= 64)
);
--> statement-breakpoint
ALTER TABLE "external_ref" ADD COLUMN "base" jsonb;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "moving_from" text;--> statement-breakpoint
ALTER TABLE "embedded_file" ADD CONSTRAINT "embedded_file_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_connection" ADD CONSTRAINT "import_connection_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_connection" ADD CONSTRAINT "import_connection_creator_fk" FOREIGN KEY ("workspace_id","created_by") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_item" ADD CONSTRAINT "import_item_run_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."import_run"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_note" ADD CONSTRAINT "import_note_run_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."import_run"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_run" ADD CONSTRAINT "import_run_connection_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."import_connection"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_run" ADD CONSTRAINT "import_run_dry_run_fk" FOREIGN KEY ("workspace_id","dry_run_id") REFERENCES "public"."import_run"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_run" ADD CONSTRAINT "import_run_starter_fk" FOREIGN KEY ("workspace_id","started_by") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "embedded_file_storage_key_unique" ON "embedded_file" USING btree ("storage_key") WHERE "embedded_file"."storage_key" is not null;--> statement-breakpoint
CREATE INDEX "embedded_file_owner_idx" ON "embedded_file" USING btree ("workspace_id","owner_type","owner_id");--> statement-breakpoint
CREATE INDEX "embedded_file_status_idx" ON "embedded_file" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "import_connection_open_unique" ON "import_connection" USING btree ("workspace_id") WHERE "import_connection"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "import_item_run_kind_seq_idx" ON "import_item" USING btree ("run_id","kind","seq");--> statement-breakpoint
CREATE INDEX "import_note_run_severity_code_idx" ON "import_note" USING btree ("run_id","severity","code");--> statement-breakpoint
CREATE UNIQUE INDEX "import_run_active_unique" ON "import_run" USING btree ("workspace_id") WHERE "import_run"."status" in ('queued', 'running', 'paused');--> statement-breakpoint
CREATE INDEX "import_run_connection_idx" ON "import_run" USING btree ("connection_id");--> statement-breakpoint
ALTER TABLE "team" ADD CONSTRAINT "team_moving_from_known" CHECK ("team"."moving_from" is null or "team"."moving_from" in ('linear'));