CREATE TABLE `ai_spend` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text,
	`model` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ai_spend_created_at_idx` ON `ai_spend` (`created_at`);--> statement-breakpoint
-- Carry over what was already spent before this table existed.
INSERT INTO `ai_spend` (`id`, `conversation_id`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_micros`, `created_at`)
SELECT `id`, `conversation_id`, coalesce(`model`, 'unknown'), `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_micros`, `created_at`
FROM `ai_message` WHERE `role` = 'assistant';
