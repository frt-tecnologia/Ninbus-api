-- Custom SQL migration file, put your code below! --
-- 0028: convert auth_events (plain, created by 0027) to a monthly RANGE
-- partitioned table. Partitioning cannot be expressed in the Drizzle schema
-- (hence this custom migration, generated via `drizzle-kit generate --custom`).
--
-- Strategy: build the partitioned table under a TEMP name first. A same-name
-- recreate would collide with the old table's owned sequence
-- (auth_events_id_seq) — ALTER TABLE RENAME does NOT rename owned sequences,
-- so bigserial on the recreate fails with 42P07. With a temp name there are
-- ZERO collisions; the old table (and its indexes + sequence) is dropped and
-- the new one renamed into place. Index names are recreated after the drop
-- freed them. Shape (columns, composite PK, FKs, index names) matches the
-- drizzle schema / 0027 snapshot exactly.

CREATE TABLE "auth_events_new" (
	"id" bigserial,
	"user_id" text,
	"event" "auth_event" NOT NULL,
	"ip_address" inet,
	"user_agent_id" integer,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_events_new_id_occurred_at_pk" PRIMARY KEY("id","occurred_at"),
	CONSTRAINT "auth_events_new_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "auth_events_new_user_agent_id_user_agents_id_fk" FOREIGN KEY ("user_agent_id") REFERENCES "public"."user_agents"("id") ON DELETE set null ON UPDATE no action
) PARTITION BY RANGE (occurred_at);--> statement-breakpoint
DO $$
DECLARE
	start_month date;
	end_month date;
	cursor_month date;
	partition_name text;
BEGIN
	-- Partitions must cover any rows already in the source table (normally
	-- empty: 0027 and 0028 run in the same boot before traffic) plus the
	-- current month and 2 ahead (PARTITIONS_AHEAD = 2).
	SELECT LEAST(date_trunc('month', MIN(occurred_at))::date, date_trunc('month', now())::date)
		INTO start_month
		FROM "auth_events";
	IF start_month IS NULL THEN
		start_month := date_trunc('month', now())::date;
	END IF;
	end_month := (date_trunc('month', now()) + interval '2 month')::date;

	cursor_month := start_month;
	WHILE cursor_month <= end_month LOOP
		partition_name := 'auth_events_' || to_char(cursor_month, 'YYYY"m"MM');
		EXECUTE format(
			'CREATE TABLE IF NOT EXISTS %I PARTITION OF auth_events_new FOR VALUES FROM (%L) TO (%L)',
			partition_name, cursor_month, (cursor_month + interval '1 month')::date
		);
		cursor_month := (cursor_month + interval '1 month')::date;
	END LOOP;
END $$;--> statement-breakpoint
INSERT INTO "auth_events_new" ("id", "user_id", "event", "ip_address", "user_agent_id", "occurred_at")
	SELECT "id", "user_id", "event", "ip_address", "user_agent_id", "occurred_at"
	FROM "auth_events";--> statement-breakpoint
SELECT setval(
	pg_get_serial_sequence('auth_events_new', 'id'),
	GREATEST(COALESCE((SELECT MAX("id") FROM "auth_events_new"), 0) + 1, 1),
	false
);--> statement-breakpoint
DROP TABLE "auth_events";--> statement-breakpoint
ALTER TABLE "auth_events_new" RENAME TO "auth_events";--> statement-breakpoint
DO $$
BEGIN
	ALTER TABLE "auth_events" RENAME CONSTRAINT "auth_events_new_id_occurred_at_pk" TO "auth_events_id_occurred_at_pk";
EXCEPTION WHEN undefined_object THEN NULL;
END $$;--> statement-breakpoint
DO $$
BEGIN
	ALTER SEQUENCE "auth_events_new_id_seq" RENAME TO "auth_events_id_seq";
EXCEPTION WHEN undefined_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX "idx_auth_events_user_occurred" ON "auth_events" USING btree ("user_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_auth_events_occurred_brin" ON "auth_events" USING brin ("occurred_at");
