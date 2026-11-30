CREATE TABLE `team_slug_redirects` (
	`slug` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `team_slug_redirects_team_idx` ON `team_slug_redirects` (`team_id`);