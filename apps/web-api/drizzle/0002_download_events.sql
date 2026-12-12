CREATE TABLE IF NOT EXISTS `download_events` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact` text NOT NULL,
	`user_agent` text,
	`country` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_download_events_created_at` ON `download_events` (`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_download_events_artifact` ON `download_events` (`artifact`);
