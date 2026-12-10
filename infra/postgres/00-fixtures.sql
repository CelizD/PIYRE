-- F01 smoke fixture only. Actual product migrations begin F02.
CREATE SCHEMA IF NOT EXISTS sandbox_fixture;
CREATE TABLE IF NOT EXISTS sandbox_fixture.marker (id integer PRIMARY KEY, description text NOT NULL);
INSERT INTO sandbox_fixture.marker VALUES (1, 'synthetic fixture') ON CONFLICT DO NOTHING;
