-- The outbox is numbered per workspace, at commit, by a deferred constraint trigger (event_assign_seq): a reader that has
-- seen number N has seen every committed event below N, a rolled back transaction uses no number, and no application
-- statement ever waits on the sequence row (it is locked only while the commit runs). `seq` stays nullable because NOT NULL
-- cannot be deferred; a test pins that no committed row is null. Nothing may switch constraints to immediate (that would
-- fire the trigger in the middle of a transaction); a test forbids it. `ord` ranks the rows of one transaction only.
-- Isolation: a transaction that writes events must run at read committed (the default). At repeatable read or serializable
-- its commit fails with 40001 when another transaction numbered the same workspace after its snapshot; only read only
-- transactions (the event reader) may use those levels, and a test checks it.
CREATE TABLE "event_sequence" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"pruned_through" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "seq" bigint;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "ord" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "event_ord_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "event_sequence" ADD CONSTRAINT "event_sequence_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Existing events get 1..n per workspace in the order a reader would have seen them, and the sequence row counts them.
UPDATE "event" SET "seq" = "numbered"."n" FROM (SELECT "id", row_number() OVER (PARTITION BY "workspace_id" ORDER BY "occurred_at", "id") AS "n" FROM "event") AS "numbered" WHERE "event"."id" = "numbered"."id";--> statement-breakpoint
INSERT INTO "event_sequence" ("workspace_id", "last_seq") SELECT "workspace_id", count(*) FROM "event" GROUP BY "workspace_id";--> statement-breakpoint
CREATE UNIQUE INDEX "event_workspace_seq_unique" ON "event" USING btree ("workspace_id","seq");--> statement-breakpoint
-- Holds only the rows of transactions that have not committed yet.
CREATE INDEX "event_unnumbered_idx" ON "event" USING btree ("workspace_id") WHERE "event"."seq" is null;--> statement-breakpoint
-- Runs as the commit starts. The unnumbered rows it sees are this transaction's own: another transaction's rows are invisible
-- until it commits, and it numbers them before that. Workspaces are taken in id order, so a transaction that wrote two of
-- them cannot deadlock with another one that did. Every firing after the first finds nothing and returns at once.
CREATE FUNCTION "event_assign_seq"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  pending record;
  highest bigint;
BEGIN
  FOR pending IN
    SELECT "workspace_id", count(*) AS "n" FROM "event" WHERE "seq" IS NULL GROUP BY "workspace_id" ORDER BY "workspace_id"
  LOOP
    -- Takes the workspace's row lock, held until this transaction ends (the commit itself).
    INSERT INTO "event_sequence" ("workspace_id", "last_seq") VALUES (pending."workspace_id", pending."n")
    ON CONFLICT ("workspace_id") DO UPDATE SET "last_seq" = "event_sequence"."last_seq" + pending."n"
    RETURNING "last_seq" INTO highest;
    UPDATE "event" SET "seq" = highest - pending."n" + "numbered"."n"
    FROM (
      SELECT "id", row_number() OVER (ORDER BY "ord") AS "n" FROM "event"
      WHERE "workspace_id" = pending."workspace_id" AND "seq" IS NULL
    ) AS "numbered"
    WHERE "event"."id" = "numbered"."id";
  END LOOP;
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "event_assign_seq" AFTER INSERT ON "event" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "event_assign_seq"();
