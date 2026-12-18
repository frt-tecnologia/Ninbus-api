CREATE TYPE "public"."auth_event" AS ENUM('login', 'logout', 'signup', 'sse_open', 'sse_close');--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE 'device.linked';--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE 'user.registered';--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE 'artifact.renamed';--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE 'deployment.action_cancelled';--> statement-breakpoint
ALTER TYPE "public"."activity_action" ADD VALUE 'settings.updated';--> statement-breakpoint
ALTER TYPE "public"."activity_entity" ADD VALUE 'settings';--> statement-breakpoint
CREATE TABLE "auth_events" (
	"id" bigserial NOT NULL,
	"user_id" text,
	"event" "auth_event" NOT NULL,
	"ip_address" "inet",
	"user_agent_id" integer,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_events_id_occurred_at_pk" PRIMARY KEY("id","occurred_at")
);
--> statement-breakpoint
CREATE TABLE "user_agents" (
	"id" serial PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "user_agents_value_unique" UNIQUE("value")
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_user_agent_id_user_agents_id_fk" FOREIGN KEY ("user_agent_id") REFERENCES "public"."user_agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_auth_events_user_occurred" ON "auth_events" USING btree ("user_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_auth_events_occurred_brin" ON "auth_events" USING brin ("occurred_at");