-- How a capturing session's device trusted the capture CA (docs/adr/0034); null when it did not capture.
ALTER TABLE "Session" ADD COLUMN "capture_ca" TEXT;
