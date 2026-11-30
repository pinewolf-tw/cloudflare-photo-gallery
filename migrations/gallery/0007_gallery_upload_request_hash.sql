ALTER TABLE gallery_photos
ADD COLUMN upload_request_hash TEXT
  CHECK (upload_request_hash IS NULL OR (
    length(upload_request_hash) = 64
    AND upload_request_hash NOT GLOB '*[^0-9a-f]*'
  ));
