import { Telegraf } from 'telegraf';
import QRCode from 'qrcode';
import {
  findPendingRegistrationByTgId,
  markRegistrationPaid,
  findLatestPaidRegistrationByTgId,
  signTicketForRegistration,
} from './tickets.js';

// ===== ENV =====
const BOT_TOKEN   = process.env.BOT_TOKEN!;
const WEBAPP_URL  = process.env.WEBAPP_URL!;
const SCANNER_URL = process.env.SCANNER_URL!;

// Важно: chat_id менеджерского чата — СТРОКОЙ (надёжнее для -100…)
const MANAGER_CHAT_ID = (process.env.MANAGER_CHAT_ID || '').trim();

// Список ID менеджеров (кто может жать кнопку и /m42)
const MANAGER_IDS = (process.env.MANAGER_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

const isManager = (tgId?: number) => !!tgId && MANAGER_IDS.includes(String(tgId));

export const bot = new Telegraf(BOT_TOKEN);

// Диагностика при старте
console.log('MANAGER_CHAT_ID:', MANAGER_CHAT_ID || '(not set)');
console.log('MANAGER_IDS:', MANAGER_IDS.length ? MANAGER_IDS.join(',') : '(not set)');

// Пинг менеджерского чата при старте (проверяем, что бот может туда писать)
async function pingManagerOnStart() {
  if (!MANAGER_CHAT_ID) {
    console.warn('[manager] MANAGER_CHAT_ID is empty — пропускаю пинг');
    return;
  }
  try {
    const m = await bot.telegram.sendMessage(
        MANAGER_CHAT_ID,
        '✅ Bot online. MANAGER_CHAT_ID=' + MANAGER_CHAT_ID
    );
    console.log('[manager] ping ok, msg_id=', (m as any).message_id);
  } catch (e: any) {
    console.error('[manager] ping FAIL:', e?.response?.description || e?.message || e);
  }
}

// ===== Мини-UX для пользователя =====
bot.start(async (ctx) => {
  await ctx.reply('Откройте форму регистрации:', {
    reply_markup: {
      inline_keyboard: [[
        { text: '📝 Регистрация', web_app: { url: WEBAPP_URL } }
      ]]
    }
  });
  try {
    await ctx.telegram.setChatMenuButton({
      chat_id: ctx.chat?.id,
      menu_button: {
        type: 'web_app',
        text: '📝 Регистрация',
        web_app: { url: WEBAPP_URL }
      } as any
    });
  } catch (e) {
    console.error('setChatMenuButton (register) failed', e);
  }
});

// ===== Скрытая команда менеджера: /m42 (сканер) =====
bot.command('m42', async (ctx) => {
  if (!isManager(ctx.from?.id)) {
    await ctx.reply('🚫 Нет доступа. Обратитесь к организатору.');
    return;
  }
  await ctx.reply('🔐 Сканер и админ-панель:', {
    reply_markup: {
      inline_keyboard: [[
        { text: '🔎 Сканер', web_app: { url: SCANNER_URL } },
        { text: '🛠 Админ-панель', web_app: { url: (process.env.ADMIN_URL || (SCANNER_URL.replace('/scan','/admin'))) } }
      ]]
    }
  });
  try {
    await ctx.telegram.setChatMenuButton({
      chat_id: ctx.chat?.id,
      menu_button: {
        type: 'web_app',
        text: '🔎 Сканер',
        web_app: { url: SCANNER_URL }
      } as any
    });
  } catch (e) {
    console.error('setChatMenuButton (scanner) failed', e);
  }

});



// ===== Утилиты =====
bot.command('whoami', async (ctx) => {
  await ctx.reply(`Ваш Telegram ID: ${ctx.from?.id}`);
});
bot.command('here', async (ctx) => {
  await ctx.reply(`Chat ID: ${ctx.chat?.id}`);
});
bot.command('pingman', async (ctx) => {
  try {
    const m = await ctx.telegram.sendMessage(
        MANAGER_CHAT_ID,
        `🛠 Пинг от ${ctx.from?.id} (${ctx.from?.username ? '@'+ctx.from.username : '—'})`
    );
    await ctx.reply('Отправил в менеджерский чат: msg_id=' + (m as any).message_id);
  } catch (e: any) {
    await ctx.reply('❌ Не смог отправить в менеджерский чат: ' + (e?.response?.description || e?.message || e));
  }
});

// ===== Фото/чек → подтверждение пользователю (без авто-QR) =====
bot.on('photo', async (ctx, next) => {
  await ctx.reply('Спасибо! Мы проверим оплату и отправим QR-билет после подтверждения менеджером.');
  return next();
});

// ===== PDF как чек → подтверждение пользователю =====
bot.on('document', async (ctx, next) => {
  const doc = (ctx.message as any)?.document;
  const isPdf = !!doc && (doc.mime_type === 'application/pdf' || /\.pdf$/i.test(doc.file_name || ''));
  if (isPdf) {
    await ctx.reply('Спасибо! Получили PDF-чек. Менеджер проверит и вышлет QR-билет после подтверждения.');
  }
  return next();
});

// ===== Лог всех callback_query (и fallback нажатия payqr) =====
bot.on('callback_query', async (ctx, next) => {
  const cb   = ctx.update.callback_query as any;
  const data = cb?.data;
  const from = ctx.from?.id;
  const chat = cb?.message?.chat?.id;
  console.log('CBQ:', data, 'from', from, 'in chat', chat, 'ENV.MANAGER_CHAT_ID=', (process.env.MANAGER_CHAT_ID || '').trim());

  if (typeof data === 'string' && data.startsWith('payqr:')) {
    await handlePayQr(ctx);
    return;
  }
  return next();
});

// ===== Пересылка ЛС пользователя в менеджерский чат (+кнопка «Выслать QR») =====
const replyMap = new Map<number, number>(); // msg_id копии в чате менеджеров -> user_id автора

bot.on('message', async (ctx, next) => {
  try {
    if (!MANAGER_CHAT_ID) return next();

    const srcChatId = ctx.chat?.id;
    const chatType  = ctx.chat?.type;
    const fromUser  = ctx.from?.id;
    const srcMsgId  = (ctx.message as any)?.message_id;

    // Только личка боту; не дублируем из менеджерского чата
    if (chatType !== 'private') return next();
    if (String(srcChatId) === MANAGER_CHAT_ID) return next();

    console.log('[forward] from', srcChatId, 'type=', chatType, 'user=', fromUser, '→', MANAGER_CHAT_ID);

    const name  = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || 'Без имени';
    const uname = ctx.from?.username ? '@' + ctx.from.username : '—';
    const doc   = (ctx.message as any).document;
    const isPdf = !!doc && (doc.mime_type === 'application/pdf' || /\.pdf$/i.test(doc.file_name || ''));
    const hasPhotoOrDoc = !!((ctx.message as any).photo || (ctx.message as any).document);

    const type =
        (ctx.message as any).text      ? 'text'    :
            (ctx.message as any).photo     ? 'photo'   :
                (ctx.message as any).document  ? 'document':
                    (ctx.message as any).voice     ? 'voice'   :
                        (ctx.message as any).video     ? 'video'   :
                            (ctx.message as any).sticker   ? 'sticker' :
                                (ctx.message as any).contact   ? 'contact' :
                                    (ctx.message as any).location  ? 'location':
                                        'message';

    // 1) Инфо-блок с кнопкой
    let infoMsg: any;
    try {
      infoMsg = await ctx.telegram.sendMessage(
          MANAGER_CHAT_ID,
          `📩 <b>Новое сообщение от пользователя</b>\n` +
          `ID: <code>${fromUser}</code>\n` +
          `Имя: ${name}\n` +
          `Юзернейм: ${uname}\n` +
          `Тип: ${type}${isPdf ? ' · PDF чек' : (hasPhotoOrDoc ? ' · вложение' : '')}`,
          {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: {
              inline_keyboard: [[
                { text: '🎟️ Выслать QR клиенту', callback_data: `payqr:${fromUser}` }
              ]]
            }
          }
      );
      console.log('[forward] info sent msg_id=', infoMsg.message_id);
    } catch (e: any) {
      const err = e?.response?.description || e?.message || e;
      console.error('[forward] sendMessage to MANAGER_CHAT_ID failed:', err);
      await ctx.reply('⚠️ Временно не могу доставить сообщение менеджерам. Сообщите организатору вручную.');
      return next();
    }

    // 2) Копия исходного сообщения (медиа/доки сохраняются) — в reply к инфо-блоку
    if (srcMsgId && srcChatId) {
      try {
        const copy = await ctx.telegram.copyMessage(
            MANAGER_CHAT_ID,
            String(srcChatId),
            srcMsgId,
            { reply_to_message_id: infoMsg.message_id, allow_sending_without_reply: true }
        );
        const mid = (copy as any)?.message_id as number;
        if (mid) replyMap.set(mid, fromUser!);
        console.log('[forward] copy ok msg_id=', mid);
      } catch (e: any) {
        console.error('[forward] copyMessage failed:', e?.response?.description || e?.message || e);
      }
    }
  } catch (e: any) {
    console.error('[forward] fatal:', e?.response?.description || e?.message || e);
  }
  return next();
});

// ===== Reply-router (ответ менеджера → пользователю) =====
bot.on('message', async (ctx, next) => {
  try {
    if (!MANAGER_CHAT_ID) return next();
    if (String(ctx.chat?.id) !== MANAGER_CHAT_ID) return next();

    const replyTo = (ctx.message as any)?.reply_to_message;
    if (!replyTo) return next();

    let destUserId = replyMap.get(replyTo.message_id);
    if (!destUserId) {
      const text = (replyTo.text || replyTo.caption || '') as string;
      const m = text?.match?.(/ID:\s*(\d+)/);
      if (m) destUserId = Number(m[1]);
    }
    if (!destUserId) return next();

    const managerMsgId = (ctx.message as any).message_id;
    await ctx.telegram.copyMessage(String(destUserId), MANAGER_CHAT_ID, managerMsgId);
    await ctx.reply('↩️ Ответ отправлен пользователю.', { reply_to_message_id: managerMsgId });
  } catch (e: any) {
    console.error('Reply router error:', e?.response?.description || e);
  }
  return next();
});

// ===== Основной роут для кнопки «🎟️ Выслать QR клиенту» =====
bot.action(/payqr:(\d+)/, async (ctx) => {
  await handlePayQr(ctx);
});

// ===== Реальная логика выдачи билета по нажатию =====
async function handlePayQr(ctx: any) {
  const cb           = ctx.update?.callback_query as any;
  const cbChatId     = String(cb?.message?.chat?.id || ctx.chat?.id || '');
  const anchorMsgId  = cb?.message?.message_id;
  const clicker      = ctx.from?.id;
  const envChatId    = (process.env.MANAGER_CHAT_ID || '').trim();
  const managerIds   = (process.env.MANAGER_IDS || '').split(',').map(s=>s.trim()).filter(Boolean);
  const isManager    = (id?: number) => !!id && managerIds.includes(String(id));

  // userTgId берём либо из regex (если вызвано через bot.action), либо из data (fallback)
  let userTgId: number | null = null;
  if (ctx.match && ctx.match[1]) userTgId = Number(ctx.match[1]);
  else {
    const m = String(cb?.data || '').match(/^payqr:(\d+)$/);
    if (m) userTgId = Number(m[1]);
  }

  // Мгновенный ACK, чтобы убрать «часики»
  try { await ctx.answerCbQuery('Обрабатываю…'); } catch {}

  // Диагностика
  console.log('[payqr] click by', clicker, 'cbChatId=', cbChatId, 'envChatId=', envChatId, 'user=', userTgId, 'managerIds=', managerIds.join(','));

  // Предупреждения, но не блокируем (чтобы не зависеть от .env)
  if (!isManager(clicker)) {
    await ctx.reply('🚫 У вас нет прав на отправку билета (вы не в MANAGER_IDS).', {
      reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
    });
    return;
  }
  if (envChatId && cbChatId !== envChatId) {
    await ctx.reply(`⚠️ Предупреждение: MANAGER_CHAT_ID в .env = ${envChatId}, а клик пришёл из ${cbChatId}. Продолжаю всё равно.`, {
      reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
    });
  }
  if (!userTgId) {
    await ctx.reply('❌ Не удалось определить пользователя для выдачи билета.', {
      reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
    });
    return;
  }

  const notice = await ctx.reply(`⏳ Генерирую QR для пользователя ${userTgId}…`, {
    reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
  });

  try {
    // 1) pending -> paid (назначит ticket_no), иначе берём последнюю paid
    let reg = await findPendingRegistrationByTgId(userTgId);
    if (reg) reg = await markRegistrationPaid(reg.id);
    else     reg = await findLatestPaidRegistrationByTgId(userTgId);

    if (!reg) {
      await ctx.reply('❌ Не найдена регистрация (ожидает/оплачена).', {
        reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
      });
      return;
    }

    // Страховка: если по какой-то причине ещё нет ticket_no — дожмём
    if (!reg.ticket_no) {
      reg = await markRegistrationPaid(reg.id);
      if (!reg.ticket_no) {
        await ctx.reply('❌ Не удалось назначить номер билета.', {
          reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
        });
        return;
      }
    }

    // 2) токен {eid, tn} -> QR
    const token     = await signTicketForRegistration(reg);
    const pngBuffer = await QRCode.toBuffer(token, { errorCorrectionLevel: 'M' });
    const prettyNo  = `E${reg.event_id}-${String(reg.ticket_no).padStart(4,'0')}`;

    // 3) отправка клиенту
    await ctx.telegram.sendPhoto(String(userTgId), { source: pngBuffer }, {
      caption: `Ваш QR-билет.\nНомер: ${prettyNo}`,
    });

    await ctx.reply(`✅ QR отправлен пользователю ${userTgId}. Номер: ${prettyNo}`, {
      reply_to_message_id: (notice as any).message_id, allow_sending_without_reply: true,
    });
    console.log('[payqr] DONE for user', userTgId);
  } catch (e: any) {
    const msg = String(e?.response?.description || e?.message || e);
    console.error('[payqr] ERROR:', msg);
    try { await ctx.answerCbQuery('Ошибка', { show_alert: true }); } catch {}
    await ctx.reply('❌ Ошибка при выдаче QR: ' + msg, {
      reply_to_message_id: anchorMsgId, allow_sending_without_reply: true,
    });
  }
}

// ===== Старт бота =====
export async function launchBot() {
  console.log('Launching bot (long polling)...');
  await bot.launch();
  console.log('Bot started');

  // Пинг в менеджерский чат (убедиться, что доставляется)
  await pingManagerOnStart();

  process.once('SIGINT', () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));
}