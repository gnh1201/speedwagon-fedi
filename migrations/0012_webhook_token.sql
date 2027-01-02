-- Sent to the webhook as "Authorization: Bearer <token>". Issued by the receiver, so it has to stay readable.
ALTER TABLE agents ADD COLUMN webhook_token TEXT;
