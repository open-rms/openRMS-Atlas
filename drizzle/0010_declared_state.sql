-- Sysop-declared state (Spec atlas/openapi.yaml Declared; winlink-compat.md): active while declared_until > now().
ALTER TABLE "gateway" ADD COLUMN "declared_state" text;--> statement-breakpoint
ALTER TABLE "gateway" ADD COLUMN "declared_note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "gateway" ADD COLUMN "declared_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gateway" ADD COLUMN "declared_at" timestamp with time zone;