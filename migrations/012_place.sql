-- Where a purchase happened, in words: the street and the city ("Broadway, NYC") for a
-- transaction's latitude and longitude, looked up once (OpenStreetMap's Nominatim) and kept.
-- A spot is its coordinates rounded to four decimals (about 11 m), so the coffee shop's every
-- charge shares one lookup. `label` is null when the lookup found no address there; a lookup
-- that failed (no network, a refusal) is not kept, and is tried again the next time.
CREATE TABLE place (
  lat_e4 integer NOT NULL,
  lon_e4 integer NOT NULL,
  label text,
  looked_up_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lat_e4, lon_e4)
);
