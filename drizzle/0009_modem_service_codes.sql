-- Community codes for open modems that Pat v1.1.0 already knows (Spec modes.md, service-codes.md).
INSERT INTO "service_code" ("code", "visibility", "description") VALUES
  ('MODEM73', 'public', 'modem73 gateways (dialed as packet over KISS)'),
  ('IONHF', 'public', 'ION HF gateways (dialed as VARA)'),
  ('VARDEFM', 'public', 'VardeFM gateways (FM; dialed as VARA FM)')
ON CONFLICT ("code") DO UPDATE SET "visibility" = 'public', "description" = EXCLUDED."description";
