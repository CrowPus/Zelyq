CREATE TABLE "team_slug_redirects" (
	"slug" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "team_slug_redirects" ADD CONSTRAINT "team_slug_redirects_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_slug_redirects_team_idx" ON "team_slug_redirects" USING btree ("team_id");