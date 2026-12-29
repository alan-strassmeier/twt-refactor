'use strict';

const { randomUUID } = require('node:crypto');
const { getPool } = require('./database');

const saveAttempt = (client, phone, stage, details = {}) => client.query(`
  INSERT INTO whatsapp_baixa.conversation_attempts
    (phone, attempt_id, driver_name, stage, expires_at, started_at)
  VALUES ($1, $2, $3, $4, now() + interval '15 minutes', COALESCE($5::timestamptz, now()))
  ON CONFLICT (phone) DO UPDATE SET
    attempt_id = CASE WHEN conversation_attempts.closed_at IS NULL
      THEN conversation_attempts.attempt_id ELSE EXCLUDED.attempt_id END,
    driver_name = EXCLUDED.driver_name, stage = EXCLUDED.stage,
    minuta = CASE WHEN conversation_attempts.closed_at IS NULL THEN conversation_attempts.minuta END,
    started_at = CASE WHEN conversation_attempts.closed_at IS NULL
      THEN conversation_attempts.started_at ELSE EXCLUDED.started_at END,
    last_activity_at = now(), expires_at = EXCLUDED.expires_at, closed_at = NULL
`, [phone, randomUUID(), String(details.driverName || 'motorista').slice(0, 120), stage, details.startedAt || null]);

const touchAttempt = async (phone, driverName) => {
  // Preservar timeout ocorrido antes de uma mensagem de retomada, mesmo que
  // o monitor ainda não tenha passado pela conversa nos últimos 30 segundos.
  const alertPhone = String(process.env.WHATSAPP_TIMEOUT_ALERT_PHONE || '5551993162358').replace(/\D/g, '');
  await expireAttempts(alertPhone, getPool(), phone);
  return getPool().query(`
  UPDATE whatsapp_baixa.conversation_attempts
  SET last_activity_at = now(), expires_at = now() + interval '15 minutes',
      driver_name = COALESCE(NULLIF($2, ''), driver_name)
  WHERE phone = $1 AND closed_at IS NULL AND expires_at > now()
`, [phone, String(driverName || '').slice(0, 120)]);
};

const finishAttempt = (client, phone) => client.query(`
  UPDATE whatsapp_baixa.conversation_attempts SET closed_at = now()
  WHERE phone = $1 AND closed_at IS NULL
`, [phone]);

const expireAttempts = async (alertPhone, db = getPool(), phone = null) => {
  if (!/^\d{10,15}$/.test(alertPhone)) throw new Error('Número de alerta de timeout inválido.');
  // Uma única operação fecha a tentativa e cria dois avisos duráveis.
  // Não expirar enquanto houver mensagem do usuário aguardando processamento.
  await db.query(`
    WITH due AS (
      SELECT a.phone FROM whatsapp_baixa.conversation_attempts a
      WHERE a.closed_at IS NULL AND a.expires_at <= now()
        AND ($2::text IS NULL OR a.phone = $2)
        AND ($2::text IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM whatsapp_baixa.webhook_inbox inbox
          WHERE inbox.status IN ('pending', 'processing')
            AND jsonb_path_exists(inbox.payload,
              '$.entry[*].changes[*].value.messages[*] ? (@.from == $phone)',
              jsonb_build_object('phone', a.phone))
        ))
      ORDER BY a.expires_at FOR UPDATE SKIP LOCKED LIMIT 20
    ), expired AS (
      UPDATE whatsapp_baixa.conversation_attempts a SET closed_at = now()
      FROM due WHERE a.phone = due.phone
      RETURNING a.*
    )
    INSERT INTO whatsapp_baixa.timeout_notifications (attempt_id, recipient, kind, snapshot)
    SELECT e.attempt_id, CASE WHEN k.kind = 'user' THEN e.phone ELSE $1 END,
      k.kind, to_jsonb(e)
    FROM expired e CROSS JOIN (VALUES ('user'), ('alert')) k(kind)
    WHERE NOT EXISTS (
      SELECT 1 FROM whatsapp_baixa.state_kv s
      WHERE s.key = 'whatsapp:delivered:minuta:' || e.minuta::text AND s.expires_at > now()
    )
    ON CONFLICT (attempt_id, kind) DO NOTHING
  `, [alertPhone, phone]);
};

const claimNotification = async () => {
  const result = await getPool().query(`
    WITH next AS (
      SELECT id FROM whatsapp_baixa.timeout_notifications
      WHERE status = 'pending' AND available_at <= now()
      ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE whatsapp_baixa.timeout_notifications n
    SET status = 'sending', attempts = attempts + 1, updated_at = now()
    FROM next WHERE n.id = next.id RETURNING n.*
  `);
  return result.rows[0] || null;
};

const settleNotification = (id, status, message = '') => getPool().query(`
  UPDATE whatsapp_baixa.timeout_notifications
  SET status = $2, last_error = left($3, 500), updated_at = now(),
      available_at = now() + interval '1 minute'
  WHERE id = $1 AND status = 'sending'
`, [id, status, message]);

module.exports = { saveAttempt, touchAttempt, finishAttempt, expireAttempts,
  claimNotification, settleNotification };
