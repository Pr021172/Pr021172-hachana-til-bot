import Anthropic from '@anthropic-ai/sdk';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import express from 'express';
import cron from 'node-cron';
import { readFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import 'dotenv/config';

const __dir = dirname(fileURLToPath(import.meta.url));

// ── Config ────────────────────────────────────────────────────────────────────
const GREEN_API_HOST     = process.env.GREEN_API_HOST || 'https://api.green-api.com';
const GREEN_API_INSTANCE = process.env.GREEN_API_INSTANCE || '';
const GREEN_API_TOKEN    = process.env.GREEN_API_TOKEN    || '';
const GREEN_API_URL      = `${GREEN_API_HOST}/waInstance${GREEN_API_INSTANCE}`;
const ANTHROPIC_API_KEY  = process.env.ANTHROPIC_API_KEY  || '';
const LLM_MODEL          = process.env.LLM_MODEL          || 'claude-haiku-4-5';
const DB_PATH            = process.env.DATABASE_PATH      || 'data/conversations.json';
const MAX_HISTORY        = parseInt(process.env.MAX_HISTORY || '20', 10);
const SPEC               = JSON.parse(readFileSync(join(__dir, 'spec.json'), 'utf-8'));
const LANDING_PAGE       = 'https://hachana-til-landing.vercel.app';

// ── Database ──────────────────────────────────────────────────────────────────
mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new Low(new JSONFile(DB_PATH), { conversations: [], processed: [], leads: [], reminders: [], drip_started: [] });
await db.read();
if (!db.data.reminders)    { db.data.reminders    = []; await db.write(); }
if (!db.data.drip_started) { db.data.drip_started = []; await db.write(); }

function isProcessed(id) { return db.data.processed.includes(id); }
function markProcessed(id) { db.data.processed.push(id); db.write(); }
function appendMsg(chatId, role, content) {
  db.data.conversations.push({ chatId, role, content, ts: Date.now() });
  db.write();
}
function getHistory(chatId) {
  return db.data.conversations.filter(r => r.chatId === chatId)
    .slice(-MAX_HISTORY).map(r => ({ role: r.role, content: r.content }));
}
function saveLead(chatId, name, phone, interestLevel, planInterest, notes = '') {
  const idx = db.data.leads.findIndex(l => l.chatId === chatId);
  const lead = { chatId, name, phone, interestLevel, planInterest, notes, ts: new Date().toISOString() };
  if (idx >= 0) db.data.leads[idx] = lead;
  else db.data.leads.push(lead);
  db.write();
}

function isFirstContact(chatId) {
  return !db.data.conversations.some(r => r.chatId === chatId);
}
function hasDripStarted(chatId) {
  return db.data.drip_started.includes(chatId);
}
function markDripStarted(chatId) {
  if (!hasDripStarted(chatId)) { db.data.drip_started.push(chatId); db.write(); }
}
function scheduleDrip(chatId) {
  if (hasDripStarted(chatId)) return;
  const now = Date.now();
  const steps = [
    { h: 24,  msg: `היי! 👋 קראת את המדריך?\n\nרוב האנשים מופתעים מטעות #1 — חוסר הכנה מנטלית.\nכי כולם חושבים שגיבוש = כושר.\nאבל 90% מהנשירה היא בגלל הראש, לא הגוף.\n\nבקורס בניתי חלק שלם של כלים מנטליים מ-15 שנות הדרכה. רוצה לשמוע עוד? תגיב/י *כן* 👇` },
    { h: 48,  msg: `עוד משהו שחשוב שתדע/י 💡\n\nדפ"ר זה חצי מהציון ברוב היחידות.\nציון נמוך = דלתות סגורות — לא משנה כמה חזק/ה את/ה.\n\nבקורס: 200+ שאלות דפ"ר בכל הנושאים, כל שאלה עם הסבר מפורט.\n\n👉 להצטרפות: ${LANDING_PAGE}` },
    { h: 96,  msg: `היי, שאלה קצרה ⏱️\n\nמתי הגיוס שלך?\n\nא. בחודשים הקרובים\nב. עוד חצי שנה\nג. עוד לא יודע/ת\n\nתגיב/י עם א, ב, או ג — אשלח לך את הטיפ הכי רלוונטי 🎯` },
    { h: 120, msg: `הודעה אחרונה ממני 🙏\n\nבניתי את הכנה טיל כי רציתי שלכל מתגייס/ת יהיה את מה שלמדתי ב-30 שנות שירות.\n\nאם יש שאלות — על הגיוס, הגיבוש, ההכנה — אני כאן. ❤️\n\n📌 בסיס 297₪: ${LANDING_PAGE}\n⭐ ליווי VIP 1,497₪: ${LANDING_PAGE}\n\nפרח — הכנה טיל 🚀` },
  ];
  for (const s of steps) {
    db.data.reminders.push({
      id: `drip_${chatId}_${s.h}`,
      chatId, remindAt: now + s.h * 3600000,
      message: s.msg, sent: false,
      createdAt: new Date().toISOString(),
    });
  }
  markDripStarted(chatId);
  db.write();
  console.log(`📅 רצף 5 ימים תוזמן → ${chatId}`);
}

// ── WhatsApp ──────────────────────────────────────────────────────────────────
async function sendReply(chatId, text) {
  await fetch(`${GREEN_API_URL}/sendMessage/${GREEN_API_TOKEN}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, message: text }),
  });
}
async function sendToPhone(phone, text) { await sendReply(`${phone}@c.us`, text); }

// ── Reminder scheduler (runs every minute) ────────────────────────────────────
cron.schedule('* * * * *', async () => {
  const now = Date.now();
  const due = db.data.reminders.filter(r => !r.sent && r.remindAt <= now);
  for (const r of due) {
    try { await sendReply(r.chatId, r.message); r.sent = true; }
    catch (e) { console.error('Reminder failed:', e.message); }
  }
  if (due.length > 0) db.write();
});

// ── Tools ─────────────────────────────────────────────────────────────────────
const TOOLS = {
  request_human_handoff: {
    schema: {
      name: 'request_human_handoff',
      description: 'העבר לקוח לנציג אנושי כשרוצה לקנות/להירשם/לדבר עם בן אדם.',
      input_schema: {
        type: 'object',
        properties: {
          chat_id:       { type: 'string', description: 'filled by framework' },
          customerName:  { type: 'string', description: 'שם הלקוח' },
          customerPhone: { type: 'string', description: 'טלפון הלקוח' },
        },
        required: ['chat_id'],
      },
    },
    async fn({ chatId, customerName = '', customerPhone = '' }) {
      const h = SPEC.handoff || {};
      let msg = '📩 פנייה חדשה!\n';
      if (customerName)  msg += `שם: ${customerName}\n`;
      if (customerPhone) msg += `טלפון: ${customerPhone}\n`;
      msg += `מזהה: ${chatId}`;
      if (h.manager_phone) { try { await sendToPhone(h.manager_phone, msg); } catch {} }
      return `מעולה! ${h.manager_name || 'הנציג'} יחזור אליך בהקדם 😊\n\nבינתיים אפשר לראות את כל הפרטים ולרכוש כאן:\n${LANDING_PAGE}`;
    },
  },

  save_lead: {
    schema: {
      name: 'save_lead',
      description: 'שמור או עדכן ליד. קרא אחרי שאספת מידע על הלקוח.',
      input_schema: {
        type: 'object',
        properties: {
          chat_id:       { type: 'string', description: 'filled by framework' },
          name:          { type: 'string' },
          phone:         { type: 'string' },
          interestLevel: { type: 'string', enum: ['חם','פושר','קר'], description: 'חם=רוצה לקנות עכשיו, פושר=מתעניין, קר=סקרן בלבד' },
          planInterest:  { type: 'string', enum: ['297','1497','לא ברור'] },
          notes:         { type: 'string', description: 'הערות קצרות — מה הדאגה שלו, כמה זמן עד גיוס' },
        },
        required: ['chat_id', 'interestLevel'],
      },
    },
    async fn({ chatId, name = '', phone = '', interestLevel = '', planInterest = 'לא ברור', notes = '' }) {
      saveLead(chatId, name, phone, interestLevel, planInterest, notes);
      return 'ליד נשמר';
    },
  },

  schedule_reminder: {
    schema: {
      name: 'schedule_reminder',
      description: 'קבע תזכורת — הבוט ישלח ללקוח הודעה בזמן שצוין.',
      input_schema: {
        type: 'object',
        properties: {
          chat_id:       { type: 'string', description: 'filled by framework' },
          delay_minutes: { type: 'number', description: 'דקות מעכשיו. 60=שעה, 1440=מחר, 10080=שבוע' },
          message:       { type: 'string', description: 'הטקסט שישלח ללקוח' },
        },
        required: ['chat_id', 'delay_minutes', 'message'],
      },
    },
    async fn({ chatId, delay_minutes, message }) {
      const remindAt = Date.now() + delay_minutes * 60 * 1000;
      const id = `rem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      db.data.reminders.push({ id, chatId, remindAt, message, sent: false, createdAt: new Date().toISOString() });
      db.write();
      const formatted = new Date(remindAt).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
      return `תזכורת נקבעה ל-${formatted}`;
    },
  },

  list_reminders: {
    schema: {
      name: 'list_reminders',
      description: 'הצג תזכורות ממתינות של הלקוח.',
      input_schema: {
        type: 'object',
        properties: { chat_id: { type: 'string', description: 'filled by framework' } },
        required: ['chat_id'],
      },
    },
    async fn({ chatId }) {
      const pending = db.data.reminders.filter(r => r.chatId === chatId && !r.sent);
      if (!pending.length) return 'אין תזכורות ממתינות.';
      return pending.map((r, i) => {
        const d = new Date(r.remindAt).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
        return `${i + 1}. ${d}: ${r.message}`;
      }).join('\n');
    },
  },

  cancel_reminder: {
    schema: {
      name: 'cancel_reminder',
      description: 'בטל תזכורת ממתינה.',
      input_schema: {
        type: 'object',
        properties: {
          chat_id:         { type: 'string', description: 'filled by framework' },
          reminder_index:  { type: 'number', description: 'מספר התזכורת (1=ראשונה)' },
        },
        required: ['chat_id', 'reminder_index'],
      },
    },
    async fn({ chatId, reminder_index }) {
      const pending = db.data.reminders.filter(r => r.chatId === chatId && !r.sent);
      const target = pending[reminder_index - 1];
      if (!target) return 'לא נמצאה תזכורת.';
      target.sent = true;
      db.write();
      return 'התזכורת בוטלה.';
    },
  },

  send_catalog: {
    schema: {
      name: 'send_catalog',
      description: 'שלח קטלוג מחירים מפורט עם קישור לרכישה. קרא כשלקוח שואל על מחירים או מה כולל כל תוכנית.',
      input_schema: {
        type: 'object',
        properties: { chat_id: { type: 'string', description: 'filled by framework' } },
        required: ['chat_id'],
      },
    },
    async fn({ chatId }) {
      const catalog =
`📋 *תוכניות הכנה טיל*

━━━━━━━━━━━━━━━━━━
🎯 *תוכנית בסיס — 297₪*
✅ גישה מלאה לכל תוכן האפליקציה
✅ מפת דרך מצו ראשון עד גיוס
✅ תרגול דפ"ר ועברית — מאות שאלות
✅ תוכנית כושר 12 שבועות מובנים
✅ הכנה מנטלית וכלים לחוסן נפשי
✅ מדריך יחידות, פרופיל רפואי, צ'קליסט

━━━━━━━━━━━━━━━━━━
⭐ *תוכנית מלאה — 1,497₪*
✅ כל מה שבתוכנית הבסיס
✅ ליווי אישי צמוד
✅ שיחות טלפון / זום
✅ בניית תוכנית אישית מותאמת

━━━━━━━━━━━━━━━━━━
💳 *לרכישה ומידע נוסף:*
${LANDING_PAGE}`;
      await sendReply(chatId, catalog);
      return 'קטלוג נשלח';
    },
  },
};

// ── Prompt ────────────────────────────────────────────────────────────────────
function buildPrompt() {
  const { identity, scope, knowledge, extras = {} } = SPEC;
  const kb = knowledge.kb_sections;
  const toolList = Object.entries(TOOLS)
    .map(([n, t]) => `- \`${n}\`: ${t.schema.description}`).join('\n');
  return `אתה ${identity.name} — בוט WhatsApp של אפליקציית הכנה לצבא.

## אופי
${identity.tone_description}.
ענה תמיד בעברית. תשובות קצרות (2-4 משפטים). שימוש מינימלי באמוג'י.

## ידע
${kb.offerings}
מחירים: ${kb.pricing}
מדיניות: ${kb.policies}
שאלות נפוצות: ${kb.faq}
קישור לרכישה: ${LANDING_PAGE}

## שעות פעילות
${kb.hours}
מחוץ לשעות: "${extras.off_hours_message}"

## תחום
כן: ${scope.in_scope.join(', ')}
לא: "${scope.out_of_scope_response}"

## זיהוי שלב הלקוח
שאל שאלות מסייעות כדי להבין את הלקוח ולסווג אותו:
- "כמה זמן עד הגיוס שלך?"
- "מה מדאיג אותך הכי הרבה לגבי הגיוס?"
קרא ל-save_lead עם הפרטים:
"חם" = שאל על מחיר / הגיוס בקרוב / רוצה לקנות
"פושר" = מתעניין אבל עוד לא בשל
"קר" = רק סקרן, גיוס רחוק

## קטלוג ומחירים
כשלקוח שואל על מחירים, תוכניות, או "מה כולל" — קרא ל-send_catalog.
תמיד כלול את ${LANDING_PAGE} כשמדברים על רכישה.

## תזכורות
אם לקוח אומר "תזכיר לי", "אחשוב על זה", "אחזור" — הצע תזכורת:
"רוצה שאזכיר לך בעוד שעה / מחר / שבוע?"
וקרא ל-schedule_reminder.

## כלים
${toolList}

כשלקוח רוצה לקנות/להירשם/לדבר עם נציג — קרא מיד ל-request_human_handoff.`.trim();
}

// ── Agent ─────────────────────────────────────────────────────────────────────
const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const INJECT = new Set(['request_human_handoff','save_lead','schedule_reminder','list_reminders','cancel_reminder','send_catalog']);

async function handleMessage(chatId, text) {
  const history = getHistory(chatId);
  const messages = [...history, { role: 'user', content: text }];
  appendMsg(chatId, 'user', text);
  const tools = Object.values(TOOLS).map(t => t.schema);
  for (let i = 0; i < 5; i++) {
    const res = await client.messages.create({
      model: LLM_MODEL, max_tokens: 1024,
      system: buildPrompt(), messages, tools,
    });
    if (res.stop_reason === 'tool_use') {
      const tuses = res.content.filter(b => b.type === 'tool_use');
      const results = await Promise.all(tuses.map(async tu => {
        const input = { ...tu.input };
        if (INJECT.has(tu.name)) input.chatId = chatId;
        const result = await TOOLS[tu.name]?.fn(input) ?? 'כלי לא נמצא';
        return { type: 'tool_result', tool_use_id: tu.id, content: String(result) };
      }));
      messages.push({ role: 'assistant', content: res.content });
      messages.push({ role: 'user', content: results });
      continue;
    }
    const reply = res.content.filter(b => b.type === 'text').map(b => b.text).join(' ').trim()
      || 'מצטער, לא הצלחתי לענות.';
    appendMsg(chatId, 'assistant', reply);
    return reply;
  }
  return 'מצטער, משהו תקע אותי 😅 נסה שוב.';
}

// ── Business hours ────────────────────────────────────────────────────────────
function isBusinessHours() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  const day = now.getDay();
  if (day === 5 || day === 6) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= 480 && mins <= 1260;
}

// ── Server ────────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

app.get('/health', (_, res) => res.json({ status: 'ok', bot: SPEC.identity.name }));

app.post('/webhook/green-api', async (req, res) => {
  const body = req.body;
  if (body?.typeWebhook !== 'incomingMessageReceived') return res.json({ ok: true });
  const id = body.idMessage;
  if (isProcessed(id)) return res.json({ ok: true });
  markProcessed(id);
  const chatId = body.senderData?.chatId || '';
  if (chatId.endsWith('@g.us')) return res.json({ ok: true });
  if (body.messageData?.typeMessage !== 'textMessage') return res.json({ ok: true });
  const text = body.messageData?.textMessageData?.textMessage?.trim();
  if (!text) return res.json({ ok: true });
  if (!isBusinessHours()) {
    await sendReply(chatId, SPEC.extras?.off_hours_message || 'אחזור אליך בשעות הפעילות!');
    return res.json({ ok: true });
  }
  try {
    // משתמש חדש — תפריט פתיחה + הפעלת רצף 5 ימים
    const firstContact = isFirstContact(chatId);
    if (firstContact && SPEC.opening_flow?.greeting) {
      await sendReply(chatId, SPEC.opening_flow.greeting);
      scheduleDrip(chatId);
    }
    const reply = await handleMessage(chatId, text);
    await sendReply(chatId, reply);
  } catch (e) { console.error(e); }
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot running on ${PORT}`));
