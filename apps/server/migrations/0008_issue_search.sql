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
-- fastupdate = off: a write updates the index at once. With the default pending list the planner prices every unflushed
-- entry into each search and falls back to filtering by team, which recomputes the vector of every row on each keystroke.
CREATE INDEX issue_search_vector_idx ON issue USING gin (issue_search_vector(title, description)) WITH (fastupdate = off);--> statement-breakpoint
CREATE INDEX issue_title_trgm_idx ON issue USING gin (title gin_trgm_ops) WITH (fastupdate = off);
