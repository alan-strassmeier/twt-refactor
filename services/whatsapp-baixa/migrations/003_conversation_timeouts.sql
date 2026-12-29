CREATE TABLE whatsapp_baixa.conversation_attempts (
  phone text PRIMARY KEY,
  attempt_id text NOT NULL UNIQUE,
  driver_name text NOT NULL,
  stage text NOT NULL,
  minuta bigint,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz
);
CREATE INDEX conversation_attempts_expiration_idx
  ON whatsapp_baixa.conversation_attempts (expires_at) WHERE closed_at IS NULL;

CREATE TABLE whatsapp_baixa.timeout_notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id text NOT NULL,
  recipient text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('user', 'alert')),
  snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  UNIQUE (attempt_id, kind)
);
CREATE INDEX timeout_notifications_pending_idx
  ON whatsapp_baixa.timeout_notifications (available_at, id) WHERE status = 'pending';
