-- Issue search: full text over title and description, trigram over the title. Nothing is stored on the issue row:
-- both indexes are built from the columns, so every insert and update keeps them in step inside its own transaction.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- The body is part of the index. Change it only under a new function name followed by a reindex, never with a bare
-- CREATE OR REPLACE. 100000 is MAX_DESCRIPTION_LENGTH.
CREATE OR REPLACE FUNCTION issue_search_vector(title text, description text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT setweight(to_tsvector('simple', coalesce(title, '')), 'A')
      || setweight(to_tsvector('simple', coalesce(left(description, 100000), '')), 'B')
$$;--> statement-breakpoint
CREATE INDEX issue_search_vector_idx ON issue USING gin (issue_search_vector(title, description));--> statement-breakpoint
CREATE INDEX issue_title_trgm_idx ON issue USING gin (title gin_trgm_ops);
