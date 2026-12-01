CREATE TABLE `oauth_app_authorizations` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`user_id` text NOT NULL,
	`team_id` text NOT NULL,
	`scopes` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`last_used_at` text,
	FOREIGN KEY (`app_id`) REFERENCES `oauth_apps`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_app_authorizations_unique_idx` ON `oauth_app_authorizations` (`app_id`,`user_id`,`team_id`);--> statement-breakpoint
CREATE INDEX `oauth_app_authorizations_user_idx` ON `oauth_app_authorizations` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauth_app_authorizations_team_idx` ON `oauth_app_authorizations` (`team_id`);--> statement-breakpoint
CREATE TABLE `oauth_app_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`team_id` text NOT NULL,
	`type` text NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` text NOT NULL,
	`delivered_at` text,
	`last_error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `oauth_apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oauth_app_deliveries_app_idx` ON `oauth_app_deliveries` (`app_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `oauth_app_deliveries_due_idx` ON `oauth_app_deliveries` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `oauth_app_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`authorization_id` text NOT NULL,
	`kind` text NOT NULL,
	`token_hash` text NOT NULL,
	`family_id` text NOT NULL,
	`scopes` text DEFAULT '[]' NOT NULL,
	`redirect_uri` text,
	`code_challenge` text,
	`expires_at` text NOT NULL,
	`used_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`authorization_id`) REFERENCES `oauth_app_authorizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_app_tokens_token_idx` ON `oauth_app_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `oauth_app_tokens_authorization_idx` ON `oauth_app_tokens` (`authorization_id`);--> statement-breakpoint
CREATE INDEX `oauth_app_tokens_family_idx` ON `oauth_app_tokens` (`family_id`);--> statement-breakpoint
CREATE TABLE `oauth_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`client_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`website` text NOT NULL,
	`logo_url` text,
	`redirect_uris` text DEFAULT '[]' NOT NULL,
	`scopes` text DEFAULT '[]' NOT NULL,
	`secret_hash` text,
	`secret_hint` text,
	`visibility` text DEFAULT 'private' NOT NULL,
	`verify_token` text NOT NULL,
	`verified_host` text,
	`verified_at` text,
	`events_url` text,
	`events` text DEFAULT '[]' NOT NULL,
	`events_secret` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_apps_client_idx` ON `oauth_apps` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauth_apps_team_idx` ON `oauth_apps` (`team_id`);