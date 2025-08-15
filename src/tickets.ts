import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { query } from './db.js';

const JWT_SECRET = process.env.JWT_SECRET!;

type TUser = { id: number; tg_id: number };
type TReg = {
  id: string;
  user_id: number;
  event_id: number;
  status: 'started'|'awaiting_payment'|'paid'|'checked_in'|'cancelled';
  ticket_no: number | null;
  ticket_code: string | null;
};

export async function upsertUser(tgUser: any): Promise<TUser> {
  const name = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ').trim();
  const username = tgUser.username || null;
  const tg_id = Number(tgUser.id);
  const { rows } = await query<TUser>(`
    INSERT INTO users (tg_id, name, username)
    VALUES ($1,$2,$3)
      ON CONFLICT (tg_id) DO UPDATE SET name=EXCLUDED.name, username=EXCLUDED.username
                               RETURNING id, tg_id
  `, [tg_id, name || null, username]);
  return rows[0];
}

export async function createRegistration({ tgUser, eventId, form }: any) {
  const user = await upsertUser(tgUser);
  const { rows } = await query<TReg>(`
    INSERT INTO registrations (user_id, event_id, full_name, email, phone, status)
    VALUES ($1,$2,$3,$4,$5,'awaiting_payment')
      RETURNING *
  `, [user.id, eventId, form.fullName || null, form.email || null, form.phone || null]);
  return rows[0];
}

export async function findPendingRegistrationByTgId(tgId: number) {
  const { rows } = await query<TReg>(`
    SELECT r.*
    FROM registrations r
           JOIN users u ON u.id = r.user_id
    WHERE u.tg_id = $1 AND r.status = 'awaiting_payment'
    ORDER BY r.created_at DESC
      LIMIT 1
  `, [tgId]);
  return rows[0] || null;
}

export async function findLatestPaidRegistrationByTgId(tgId: number) {
  const { rows } = await query<TReg>(`
    SELECT r.*
    FROM registrations r
           JOIN users u ON u.id = r.user_id
    WHERE u.tg_id = $1 AND r.status = 'paid'
    ORDER BY r.paid_at DESC NULLS LAST, r.created_at DESC
      LIMIT 1
  `, [tgId]);
  return rows[0] || null;
}

async function nextTicketNo(eventId: number): Promise<number> {
  const { rows } = await query<{ n: number }>(
      `SELECT COALESCE(MAX(ticket_no), 0) + 1 AS n FROM registrations WHERE event_id=$1`,
      [eventId]
  );
  return rows[0].n;
}

/**
 * Пометить регистрацию оплаченной и назначить номер билета (если ещё не назначен).
 * Возвращает обновлённую запись.
 */
export async function markRegistrationPaid(regId: string) {
  // Узнаём event_id и текущий ticket_no
  const { rows: curRows } = await query<TReg>(`SELECT * FROM registrations WHERE id=$1`, [regId]);
  const cur = curRows[0];
  if (!cur) throw new Error('registration_not_found');

  let ticketNo = cur.ticket_no;
  if (!ticketNo) {
    ticketNo = await nextTicketNo(cur.event_id);
  }

  // ticket_code оставим как хранилище токена (или служебного кода)
  const token = await signTicketByNumber(cur.event_id, ticketNo);

  const { rows } = await query<TReg>(`
    UPDATE registrations
      SET status='paid',
          paid_at=now(),
          ticket_no=$2,
          ticket_code=$3
    WHERE id=$1
    RETURNING *
  `, [regId, ticketNo, token]);

  return rows[0];
}

/** JWT c { eid, tn } — подписано секретом JWT_SECRET */
export async function signTicketByNumber(eventId: number, ticketNo: number) {
  const payload = { eid: eventId, tn: ticketNo };
  // exp опционально; можно дать 1 год, либо убрать вовсе
  return jwt.sign(payload, JWT_SECRET, { jwtid: randomId() });
}

/** Удобная обёртка: получить токен для конкретной регистрации (нужно, чтобы ticket_no уже был проставлен) */
export async function signTicketForRegistration(reg: TReg) {
  if (!reg.ticket_no) throw new Error('ticket_no_missing');
  return signTicketByNumber(reg.event_id, reg.ticket_no);
}

/**
 * Проверка на входе сканера:
 * - принимаем токен JWT
 * - достаём {eid, tn} ИЛИ (для обратной совместимости) {rid}
 * - ищем нужную регистрацию и помечаем checked_in / duplicate
 */
export async function checkinByToken(token: string, managerTgId: number) {
  let payload: any;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return { status: 'invalid' };
  }

  let reg: TReg | undefined;

  if (payload && typeof payload === 'object' && payload.eid && payload.tn) {
    const { rows } = await query<TReg>(`
      SELECT * FROM registrations
      WHERE event_id=$1 AND ticket_no=$2
      LIMIT 1
    `, [Number(payload.eid), Number(payload.tn)]);
    reg = rows[0];
  } else if (payload && payload.rid) {
    // поддержка старых QR (с rid)
    const { rows } = await query<TReg>('SELECT * FROM registrations WHERE id=$1', [payload.rid]);
    reg = rows[0];
  }

  if (!reg) return { status: 'invalid' };

  if (reg.status !== 'checked_in') {
    await query('UPDATE registrations SET status=$2, checked_in_at=now() WHERE id=$1', [reg.id, 'checked_in']);
    await query('INSERT INTO scans (registration_id, manager_tg_id, result) VALUES ($1,$2,$3)', [reg.id, managerTgId, 'first']);
    return { status: 'first', registration: reg };
  } else {
    await query('INSERT INTO scans (registration_id, manager_tg_id, result) VALUES ($1,$2,$3)', [reg.id, managerTgId, 'duplicate']);
    return { status: 'duplicate', registration: reg };
  }
}

export function randomId() {
  return crypto.randomBytes(16).toString('hex');
}