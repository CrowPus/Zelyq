CREATE TABLE `pipeline_store_builds` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`step_id` text,
	`store` text NOT NULL,
	`file` text NOT NULL,
	`app_id` text NOT NULL,
	`version` text NOT NULL,
	`build_number` text NOT NULL,
	`plan` text NOT NULL,
	`key_name` text,
	`sent_at` text,
	`sent_by` text,
	`sent` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `pipeline_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pipeline_store_builds_run_idx` ON `pipeline_store_builds` (`run_id`);