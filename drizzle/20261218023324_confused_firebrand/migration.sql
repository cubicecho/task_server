ALTER TABLE "agents" ADD COLUMN "replaceSystemPrompt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "steps" ADD COLUMN "replaceSystemPrompt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "replaceSystemPrompt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A prompt written before the layers stacked was written to stand alone, so it keeps doing that.
UPDATE "agents" SET "replaceSystemPrompt" = true WHERE btrim("systemPrompt") <> '';--> statement-breakpoint
UPDATE "tasks" SET "replaceSystemPrompt" = true WHERE btrim("systemPrompt") <> '';--> statement-breakpoint
UPDATE "steps" SET "replaceSystemPrompt" = true WHERE btrim("systemPrompt") <> '';
