CREATE TABLE "handoff_attachment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"handoff_id" uuid,
	"uploader_id" uuid NOT NULL,
	"path" text NOT NULL,
	"path_key" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"storage_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "handoff_attachment_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "handoff_attachment_path_unique" UNIQUE("handoff_id","path_key"),
	CONSTRAINT "handoff_attachment_size_range" CHECK ("handoff_attachment"."size_bytes" between 1 and 5368709120),
	CONSTRAINT "handoff_attachment_path_length" CHECK (char_length("handoff_attachment"."path") between 1 and 500),
	CONSTRAINT "handoff_attachment_content_type" CHECK ("handoff_attachment"."content_type" = 'application/octet-stream'),
	CONSTRAINT "handoff_attachment_status_known" CHECK ("handoff_attachment"."status" in ('pending', 'ready')),
	CONSTRAINT "handoff_attachment_attached_is_ready" CHECK ("handoff_attachment"."handoff_id" is null or "handoff_attachment"."status" = 'ready'),
	CONSTRAINT "handoff_attachment_ready_at_matches_status" CHECK (("handoff_attachment"."status" = 'ready') = ("handoff_attachment"."ready_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "handoff_attachment" ADD CONSTRAINT "handoff_attachment_handoff_fk" FOREIGN KEY ("workspace_id","handoff_id") REFERENCES "public"."handoff"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_attachment" ADD CONSTRAINT "handoff_attachment_uploader_fk" FOREIGN KEY ("workspace_id","uploader_id") REFERENCES "public"."member"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "handoff_attachment_uploader_idx" ON "handoff_attachment" USING btree ("uploader_id","status","created_at");--> statement-breakpoint
CREATE INDEX "handoff_attachment_handoff_idx" ON "handoff_attachment" USING btree ("handoff_id");--> statement-breakpoint
CREATE INDEX "handoff_attachment_status_created_idx" ON "handoff_attachment" USING btree ("status","created_at");