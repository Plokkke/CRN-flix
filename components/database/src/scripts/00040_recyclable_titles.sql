-- Titles of the store nobody wants anymore: on no watchlist, on no keep list, not being watched,
-- not rated high enough. Only a mark, nothing is deleted; it goes as soon as someone wants the title.
CREATE TABLE recyclable_titles (
  imdb_id VARCHAR(32) PRIMARY KEY,
  since TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
