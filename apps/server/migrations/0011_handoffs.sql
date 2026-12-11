CREATE TABLE "handoff" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"sender_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"message" text,
	"project" text,
	"reply_to_id" uuid,
	"issue_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"release_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	CONSTRAINT "handoff_workspace_number_unique" UNIQUE("workspace_id","number"),
	CONSTRAINT "handoff_workspace_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "handoff_title_length" CHECK (char_length("handoff"."title") between 1 and 200),
	CONSTRAINT "handoff_body_length" CHECK (char_length("handoff"."body") <= 100000),
	CONSTRAINT "handoff_message_length" CHECK (char_length("handoff"."message") <= 200),
	CONSTRAINT "handoff_project_format" CHECK ("handoff"."project" ~ '^[A-Za-z0-9._-]{1,64}$'),
	CONSTRAINT "handoff_released_after_created" CHECK ("handoff"."released_at" is null or "handoff"."released_at" >= "handoff"."created_at")
);
--> statement-breakpoint
CREATE TABLE "handoff_counter" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"last_number" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "handoff_recipient" (
	"handoff_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"downloaded_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"closed_by_sender_at" timestamp with time zone,
	"nudge_count" integer DEFAULT 0 NOT NULL,
	"last_nudged_at" timestamp with time zone,
	CONSTRAINT "handoff_recipient_pk" PRIMARY KEY("handoff_id","member_id"),
	CONSTRAINT "handoff_recipient_status_known" CHECK ("handoff_recipient"."status" in ('new', 'downloaded', 'working', 'done')),
	CONSTRAINT "handoff_recipient_closed_needs_done" CHECK ("handoff_recipient"."closed_by_sender_at" is null or "handoff_recipient"."status" = 'done')
);
--> statement-breakpoint
ALTER TABLE "handoff" ADD CONSTRAINT "handoff_sender_fk" FOREIGN KEY ("workspace_id","sender_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff" ADD CONSTRAINT "handoff_reply_to_fk" FOREIGN KEY ("workspace_id","reply_to_id") REFERENCES "public"."handoff"("workspace_id","id") ON DELETE set null ("reply_to_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff" ADD CONSTRAINT "handoff_issue_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issue"("workspace_id","id") ON DELETE set null ("issue_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_counter" ADD CONSTRAINT "handoff_counter_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_recipient" ADD CONSTRAINT "handoff_recipient_handoff_fk" FOREIGN KEY ("workspace_id","handoff_id") REFERENCES "public"."handoff"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_recipient" ADD CONSTRAINT "handoff_recipient_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "handoff_sender_created_idx" ON "handoff" USING btree ("sender_id","created_at");--> statement-breakpoint
CREATE INDEX "handoff_unreleased_idx" ON "handoff" USING btree ("release_at") WHERE "handoff"."released_at" is null;--> statement-breakpoint
CREATE INDEX "handoff_recipient_member_status_idx" ON "handoff_recipient" USING btree ("member_id","status");--> statement-breakpoint
CREATE INDEX "handoff_recipient_done_idx" ON "handoff_recipient" USING btree ("workspace_id","done_at");