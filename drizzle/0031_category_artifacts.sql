CREATE TABLE "category_artifacts" (
	"company_id" uuid NOT NULL,
	"artifact_id" integer NOT NULL,
	"category_id" uuid NOT NULL,
	"assigned_by" text,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "category_artifacts_company_id_artifact_id_pk" PRIMARY KEY("company_id","artifact_id")
);
--> statement-breakpoint
ALTER TABLE "category_artifacts" ADD CONSTRAINT "category_artifacts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_artifacts" ADD CONSTRAINT "category_artifacts_artifact_id_artifacts_hawkbit_sm_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("hawkbit_sm_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_artifacts" ADD CONSTRAINT "category_artifacts_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_artifacts" ADD CONSTRAINT "category_artifacts_assigned_by_user_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_category_artifacts_category" ON "category_artifacts" USING btree ("category_id");