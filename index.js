import Anthropic from '@anthropic-ai/sdk';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import express from 'express';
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

// ── Database ──────────────────────────────────────────────────────────────────
mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new Low(new JSONFile(DB_PATH), { conversations: [], processed: [], leads: [] });
await db.read();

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
function saveLead(chatId, name, phone, interestLevel, planInterest) {
  db.data.leads.push({ chatId, name, phone, interestLevel, planInterest, ts: new Date().toISOString() });
  db.write();
}

// ── WhatsApp ──────────────────────────────────────────────────────────────────
async function sendReply(chatId, text) {
  await fetch(`${GREEN_API_URL}/sendMessage/${GREEN_API_TOKEN}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, message: text }),
  });
}
async function sendToPhone(phone, text) { await sendReply(`${phone}@c.us`, text); }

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
      return `מעולה! ${h.manager_name || 'הנציג'} יחזור אליך בהקדם 😊`;
    },
  },
  save_lead: {
    schema: {
      name: 'save_lead',
      description: 'שמור ליד של לקוח מתעניין.',
      input_schema: {
        type: 'object',
        properties: {
          chat_id:       { type: 'string', description: 'filled by framework' },
          name:          { type: 'string' },
          phone:         { type: 'string' },
          interestLevel: { type: 'string', enum: ['חם','פושר','קר'] },
          planInterest:  { type: 'string', enum: ['297','1497','לא ברור'] },
        },
        required: ['chat_id'],
      },
    },
    async fn({ chatId, name = '', phone = '', interestLevel = '', planInterest = '' }) {
      saveLead(chatId, name, phone, interestLevel, planInterest);
      return 'ליד נשמר';
    },
  },
};

// ── Prompt ────────────────────────────────────────────────────────────────────
function buildPrompt() {
  const { identity, scope, knowledge, extras = {}, handoff } = SPEC;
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

## שעות פעילות
${kb.hours}
מחוץ לשעות: "${extras.off_hours_message}"

## תחום
כן: ${scope.in_scope.join(', ')}
לא: "${scope.out_of_scope_response}"

## כלים
${toolList}

כשלקוח רוצה לקנות/להירשם/לדבר עם נציג — קרא מיד ל-\`request_human_handoff\`.`.trim();
}

// ── Agent ─────────────────────────────────────────────────────────────────────
const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const INJECT = new Set(['request_human_handoff', 'save_lead']);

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
  const day = now.getDay(); // 0=Sun, 5=Fri, 6=Sat
  if (day === 5 || day === 6) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= 480 && mins <= 1260; // 08:00–21:00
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
    const reply = await handleMessage(chatId, text);
    await sendReply(chatId, reply);
  } catch (e) { console.error(e); }
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot running on ${PORT}`));
