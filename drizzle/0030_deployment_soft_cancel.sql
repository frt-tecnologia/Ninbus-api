ALTER TYPE "public"."activity_action" ADD VALUE 'deployment.canceled' BEFORE 'artifact.uploaded';--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "canceled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "canceled_by" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_canceled_by_user_id_fk" FOREIGN KEY ("canceled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;