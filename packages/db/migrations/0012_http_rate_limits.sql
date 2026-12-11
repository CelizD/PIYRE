-- Fixed-window sandbox admission, shared across API instances; private to broker function.
CREATE TABLE piyre.http_rate_windows (
  bucket text NOT NULL CHECK(bucket='global' OR bucket ~ '^[a-f0-9]{64}$'),
  window_start timestamptz NOT NULL,
  hits integer NOT NULL CHECK(hits>0 AND hits<=301),
  PRIMARY KEY(bucket,window_start)
);
ALTER TABLE piyre.http_rate_windows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON piyre.http_rate_windows FROM PUBLIC,piyre_actor,piyre_request_broker;
CREATE FUNCTION piyre_authz.admit_http(digest text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE stamp timestamptz:=date_trunc('minute',clock_timestamp()); n integer;
BEGIN
  IF NOT pg_has_role(session_user,'piyre_request_broker','MEMBER') OR digest IS NULL OR digest !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'denied' USING ERRCODE='42501';
  END IF;
  DELETE FROM piyre.http_rate_windows WHERE window_start < stamp - interval '2 minutes';
  INSERT INTO piyre.http_rate_windows VALUES('global',stamp,1)
    ON CONFLICT(bucket,window_start) DO UPDATE SET hits=least(piyre.http_rate_windows.hits+1,301)
    RETURNING hits INTO n;
  IF n>300 THEN RETURN false; END IF;
  INSERT INTO piyre.http_rate_windows VALUES(digest,stamp,1)
    ON CONFLICT(bucket,window_start) DO UPDATE SET hits=least(piyre.http_rate_windows.hits+1,31)
    RETURNING hits INTO n;
  RETURN n<=30;
END $$;
REVOKE ALL ON FUNCTION piyre_authz.admit_http(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION piyre_authz.admit_http(text) TO piyre_request_broker;
