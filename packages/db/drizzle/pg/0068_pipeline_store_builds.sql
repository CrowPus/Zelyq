CREATE TABLE "pipeline_store_builds" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"step_id" text,
	"store" text NOT NULL,
	"file" text NOT NULL,
	"app_id" text NOT NULL,
	"version" text NOT NULL,
	"build_number" text NOT NULL,
	"plan" text NOT NULL,
	"key_name" text,
	"sent_at" text,
	"sent_by" text,
	"sent" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pipeline_store_builds" ADD CONSTRAINT "pipeline_store_builds_run_id_pipeline_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."pipeline_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pipeline_store_builds_run_idx" ON "pipeline_store_builds" USING btree ("run_id");