CREATE TABLE "account_tombstone" (
	"sub" text PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
