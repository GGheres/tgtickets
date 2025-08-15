// src/server.ts
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';

import { verifyInitData, parseTgUser } from './tg-verify.js';
import { createRegistration, checkinByToken } from './tickets.js';

// для админ-эндпоинтов
import { query } from './db.js';
import { markRegistrationPaid, signTicketForRegistration } from './tickets.js';
import { bot } from './bot.js'; // нужен для отправки фото пользователю

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
app.use(express.json({ limit: '5mb' }));

// ===== статические страницы Mini App =====
app.get('/wa', (_req, res) =>
    res.sendFile(path.join(__dirname, '..', 'public', 'wa', 'index.html'))
);
app.use('/wa', express.static(path.join(__dirname, '..', 'public', 'wa')));

app.get('/scan', (_req, res) =>
    res.sendFile(path.join(__dirname, '..', 'public', 'scan', 'index.html'))
);
app.use('/scan', express.static(path.join(__dirname, '..', 'public', 'scan')));

// ===== admin (встроенная панель) =====
app.get('/admin', (_req, res) =>
    res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'index.html'))
);
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));

// ===== healthcheck =====
app.get('/health', (_req, res) => res.json({ ok: true }));

// ============================================================================
//                                API: регистрация
// ============================================================================
app.post('/api/registrations', async (req, res) => {
  const { initData, form, eventId } = req.body || {};
  console.log('initData length:', initData?.length || 0, 'form:', form);

  let tgUser: any = null;

  // проверяем подпись Mini App
  if (initData && verifyInitData(initData)) {
    tgUser = parseTgUser(initData);
  } else {
    if (process.env.NODE_ENV !== 'production') {
      tgUser = { id: 999999, first_name: 'Dev', last_name: 'User', username: 'dev' };
      console.warn('[DEV] initData missing/invalid — using fallback user');
    } else {
      return res.status(401).json({ ok: false, error: 'invalid initData' });
    }
  }

  try {
    const reg = await createRegistration({
      tgUser,
      eventId: Number(eventId) || 1,
      form: form || {},
    });

    // отправляем реквизиты оплаты в личку пользователю
    try {
      if (tgUser.id !== 999999) {
        const text =
            process.env.PAYMENT_TEXT ||
            'Реквизиты для оплаты. После оплаты пришлите фото или PDF чека сюда. Менеджер проверит и вышлет QR-билет.';
        const resp = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: tgUser.id, text }),
        });
        if (!resp.ok) {
          console.error('sendMessage failed:', await resp.text());
        }
      } else {
        console.log('[DEV] Skipping sendMessage for fallback user');
      }
    } catch (e) {
      console.error('Error sending payment text', e);
    }

    return res.json({ ok: true, regId: reg.id });
  } catch (e: any) {
    console.error('createRegistration error:', e?.message || e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

// ============================================================================
//                                API: check-in
// ============================================================================
// принимает token из QR и managerTgId; доступ только для MANAGER_IDS
const MANAGER_IDS = (process.env.MANAGER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

app.post('/api/checkin', async (req, res) => {
  try {
    const { token, managerTgId } = req.body || {};
    if (!MANAGER_IDS.includes(String(managerTgId))) {
      return res.status(403).json({ status: 'forbidden' });
    }
    const result = await checkinByToken(String(token || ''), Number(managerTgId));
    return res.json(result); // {status: 'first'|'duplicate'|'invalid', registration?}
  } catch (e: any) {
    console.error('checkin error:', e?.message || e);
    return res.status(500).json({ status: 'error' });
  }
});

// ============================================================================
//                          ADMIN: middleware авторизации
// ============================================================================
// Защита: Telegram initData + user.id ∈ MANAGER_IDS
function requireManager(req: any, res: any, next: any) {
  const initData = req.header('x-telegram-init-data') || req.body?.initData;
  if (!initData) return res.status(401).json({ ok: false, error: 'no_initData' });
  try {
    if (!verifyInitData(initData)) return res.status(401).json({ ok: false, error: 'bad_initData' });
    const tgUser = parseTgUser(initData);
    if (!MANAGER_IDS.includes(String(tgUser.id))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    (req as any).manager = tgUser;
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'invalid' });
  }
}

// ============================================================================
//                          ADMIN: список/поиск регистраций
// ============================================================================
app.get('/api/admin/registrations', requireManager, async (req, res) => {
  const { status, q, eventId, page = '1', limit = '20' } = req.query as any;
  const p = Math.max(1, parseInt(String(page)));
  const l = Math.min(100, Math.max(1, parseInt(String(limit))));
  const off = (p - 1) * l;

  const where: string[] = [];
  const args: any[] = [];
  if (status) { args.push(status); where.push(`r.status = $${args.length}`); }
  if (eventId) { args.push(Number(eventId)); where.push(`r.event_id = $${args.length}`); }
  if (q) {
    args.push(`%${q}%`);
    where.push(`(r.full_name ILIKE $${args.length} OR r.email ILIKE $${args.length} OR r.phone ILIKE $${args.length})`);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const sql = `
    SELECT r.*, u.tg_id
    FROM registrations r
    JOIN users u ON u.id = r.user_id
    ${whereSql}
    ORDER BY r.created_at DESC
    LIMIT ${l} OFFSET ${off}
  `;
  const { rows } = await query<any>(sql, args);
  res.json({ ok: true, rows });
});

// ============================================================================
//                          ADMIN: отметить оплаченной
// ============================================================================
app.post('/api/admin/registrations/:id/mark-paid', requireManager, async (req, res) => {
  const { id } = req.params;
  const reg = await markRegistrationPaid(id); // назначит ticket_no при необходимости
  res.json({ ok: true, reg });
});

// ============================================================================
//                          ADMIN: повторно выслать QR
// ============================================================================
app.post('/api/admin/registrations/:id/resend-qr', requireManager, async (req, res) => {
  const { id } = req.params;

  // нужна tg_id пользователя
  const { rows } = await query<any>(
      'SELECT r.*, u.tg_id FROM registrations r JOIN users u ON u.id=r.user_id WHERE r.id=$1',
      [id]
  );
  const reg = rows[0];
  if (!reg) return res.status(404).json({ ok: false, error: 'not_found' });

  // если ещё не paid — делаем paid (назначит ticket_no)
  if (reg.status !== 'paid' || !reg.ticket_no) {
    const updated = await markRegistrationPaid(reg.id);
    Object.assign(reg, updated);
  }

  try {
    const token = await signTicketForRegistration(reg); // JWT с {eid, tn}
    const png = await QRCode.toBuffer(token, { errorCorrectionLevel: 'M' });
    const prettyNo = `E${reg.event_id}-${String(reg.ticket_no).padStart(4, '0')}`;

    await bot.telegram.sendPhoto(String(reg.tg_id), { source: png }, {
      caption: `Ваш QR-билет.\nНомер: ${prettyNo}`
    });

    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.response?.description || e?.message || 'send_failed' });
  }
});

// ============================================================================
//                          ADMIN: экспорт CSV
// ============================================================================
app.get('/api/admin/registrations/export.csv', requireManager, async (req, res) => {
  const { status, eventId } = req.query as any;

  const where: string[] = [];
  const args: any[] = [];
  if (status) { args.push(status); where.push(`r.status = $${args.length}`); }
  if (eventId) { args.push(Number(eventId)); where.push(`r.event_id = $${args.length}`); }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const sql = `
    SELECT r.id, r.event_id, r.ticket_no, r.status, r.full_name, r.email, r.phone,
           r.created_at, r.paid_at, r.checked_in_at
    FROM registrations r
    ${whereSql}
    ORDER BY r.created_at DESC
  `;
  const { rows } = await query<any>(sql, args);

  const header = Object.keys(rows[0] || {
    id:'', event_id:'', ticket_no:'', status:'', full_name:'', email:'', phone:'',
    created_at:'', paid_at:'', checked_in_at:''
  });
  const csv = [header.join(',')]
      .concat(
          rows.map((r:any) =>
              header
                  .map((h) => (r[h] ?? '').toString().replace(/"/g, '""'))
                  .map((v) => `"${v}"`)
                  .join(',')
          )
      )
      .join('\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="registrations.csv"');
  res.send(csv);
});

// ============================================================================
//                              LAUNCH
// ============================================================================
export function launchServer() {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => console.log('API ready on :' + port));
}