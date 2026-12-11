-- Custom SQL migration file, put your code below! --
-- 0029: convert device_connections (transition-event telemetry) to monthly
-- RANGE partitions on occurred_at. Same temp-name strategy as 0028 — a
-- same-name recreate would collide with the owned sequence
-- (device_connections_id_seq): ALTER TABLE RENAME does NOT rename owned
-- sequences, so bigserial on the recreate fails with 42P07.
--
-- Shape (columns, FKs, index names) is IDENTICAL to the current table; only
-- the PK becomes the composite (id, occurred_at) required by partitioning.
-- Retention becomes a O(1) DROP PARTITION (job keeps the batched-DELETE
-- fallback for non-partitioned databases).

CREATE TABLE "device_connections_new" (
	"id" bigserial,
	"device_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"hawkbit_target_id" text,
	"device_name" text,
	"event" "connection_event" NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"ip_address" inet,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_connections_new_id_occurred_at_pk" PRIMARY KEY("id","occurred_at"),
	CONSTRAINT "device_connections_new_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "device_connections_new_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action
) PARTITION BY RANGE (occurred_at);--> statement-breakpoint
DO $$
DECLARE
	start_month date;
	end_month date;
	cursor_month date;
	partition_name text;
BEGIN
	-- Partitions must cover the EXISTING data range plus current + 2 ahead.
	SELECT date_trunc('month', MIN(occurred_at))::date
		INTO start_month
		FROM "device_connections";
	IF start_month IS NULL THEN
		start_month := date_trunc('month', now())::date;
	END IF;
	end_month := (date_trunc('month', now()) + interval '2 month')::date;

	cursor_month := start_month;
	WHILE cursor_month <= end_month LOOP
		partition_name := 'device_connections_' || to_char(cursor_month, 'YYYY"m"MM');
		EXECUTE format(
			'CREATE TABLE IF NOT EXISTS %I PARTITION OF device_connections_new FOR VALUES FROM (%L) TO (%L)',
			partition_name, cursor_month, (cursor_month + interval '1 month')::date
		);
		cursor_month := (cursor_month + interval '1 month')::date;
	END LOOP;
END $$;--> statement-breakpoint
INSERT INTO "device_connections_new" ("id", "device_id", "company_id", "hawkbit_target_id", "device_name", "event", "occurred_at", "ip_address", "recorded_at")
	SELECT "id", "device_id", "company_id", "hawkbit_target_id", "device_name", "event", "occurred_at", "ip_address", "recorded_at"
	FROM "device_connections";--> statement-breakpoint
SELECT setval(
	pg_get_serial_sequence('device_connections_new', 'id'),
	GREATEST(COALESCE((SELECT MAX("id") FROM "device_connections_new"), 0) + 1, 1),
	false
);--> statement-breakpoint
DROP TABLE "device_connections";--> statement-breakpoint
ALTER TABLE "device_connections_new" RENAME TO "device_connections";--> statement-breakpoint
DO $$
BEGIN
	ALTER TABLE "device_connections" RENAME CONSTRAINT "device_connections_new_id_occurred_at_pk" TO "device_connections_id_occurred_at_pk";
EXCEPTION WHEN undefined_object THEN NULL;
END $$;--> statement-breakpoint
DO $$
BEGIN
	ALTER SEQUENCE "device_connections_new_id_seq" RENAME TO "device_connections_id_seq";
EXCEPTION WHEN undefined_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX "idx_device_connections_company_occurred" ON "device_connections" USING btree ("company_id","occurred_at");--> statement-breakpoint
CREATE INDEX "idx_device_connections_device_occurred" ON "device_connections" USING btree ("device_id","occurred_at");
