CREATE TABLE "kb_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"trust" text DEFAULT 'curated' NOT NULL,
	"updated_by_agent_id" text NOT NULL,
	"search_vector" "tsvector",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_documents_path_unique" UNIQUE("path")
);
--> statement-breakpoint
CREATE TABLE "kb_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"agent_label" text NOT NULL,
	"kind" text NOT NULL,
	"path" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"base_version" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by_agent_id" text,
	"decision_note" text,
	"requires_owner_approval" boolean DEFAULT false NOT NULL,
	"approval_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "kb_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"changed_by_agent_id" text NOT NULL,
	"proposal_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "kb_documents_search_vector_idx" ON "kb_documents" USING gin ("search_vector");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kb_documents_search_vector_update"() RETURNS trigger AS $$
BEGIN
	NEW.search_vector :=
		setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
		setweight(to_tsvector('english', coalesce(NEW.body, '')), 'B');
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "kb_documents_search_vector_trigger"
	BEFORE INSERT OR UPDATE OF "title", "body" ON "kb_documents"
	FOR EACH ROW EXECUTE FUNCTION "kb_documents_search_vector_update"();

