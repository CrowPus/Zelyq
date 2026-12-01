CREATE TABLE "oauth_app_authorizations" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"user_id" text NOT NULL,
	"team_id" text NOT NULL,
	"scopes" text DEFAULT '[]' NOT NULL,
	"created_at" text NOT NULL,
	"last_used_at" text
);
--> statement-breakpoint
CREATE TABLE "oauth_app_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"team_id" text NOT NULL,
	"type" text NOT NULL,
	"data" text DEFAULT '{}' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" text NOT NULL,
	"delivered_at" text,
	"last_error" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_app_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"authorization_id" text NOT NULL,
	"kind" text NOT NULL,
	"token_hash" text NOT NULL,
	"family_id" text NOT NULL,
	"scopes" text DEFAULT '[]' NOT NULL,
	"redirect_uri" text,
	"code_challenge" text,
	"expires_at" text NOT NULL,
	"used_at" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_apps" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"website" text NOT NULL,
	"logo_url" text,
	"redirect_uris" text DEFAULT '[]' NOT NULL,
	"scopes" text DEFAULT '[]' NOT NULL,
	"secret_hash" text,
	"secret_hint" text,
	"visibility" text DEFAULT 'private' NOT NULL,
	"verify_token" text NOT NULL,
	"verified_host" text,
	"verified_at" text,
	"events_url" text,
	"events" text DEFAULT '[]' NOT NULL,
	"events_secret" text,
	"created_by" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_app_authorizations" ADD CONSTRAINT "oauth_app_authorizations_app_id_oauth_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."oauth_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_app_authorizations" ADD CONSTRAINT "oauth_app_authorizations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_app_authorizations" ADD CONSTRAINT "oauth_app_authorizations_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_app_deliveries" ADD CONSTRAINT "oauth_app_deliveries_app_id_oauth_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."oauth_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_app_tokens" ADD CONSTRAINT "oauth_app_tokens_authorization_id_oauth_app_authorizations_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."oauth_app_authorizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_apps" ADD CONSTRAINT "oauth_apps_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_app_authorizations_unique_idx" ON "oauth_app_authorizations" USING btree ("app_id","user_id","team_id");--> statement-breakpoint
CREATE INDEX "oauth_app_authorizations_user_idx" ON "oauth_app_authorizations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_app_authorizations_team_idx" ON "oauth_app_authorizations" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "oauth_app_deliveries_app_idx" ON "oauth_app_deliveries" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "oauth_app_deliveries_due_idx" ON "oauth_app_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_app_tokens_token_idx" ON "oauth_app_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "oauth_app_tokens_authorization_idx" ON "oauth_app_tokens" USING btree ("authorization_id");--> statement-breakpoint
CREATE INDEX "oauth_app_tokens_family_idx" ON "oauth_app_tokens" USING btree ("family_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_apps_client_idx" ON "oauth_apps" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_apps_team_idx" ON "oauth_apps" USING btree ("team_id");