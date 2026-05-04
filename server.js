/* ================================================================
   Scrnee — Backend API Server
   Keeps all API secrets off the Chrome extension.

   Routes:
     GET  /                       → health check
     POST /api/ocr                → OCR.space text extraction
     POST /api/classify           → Groq LLM classification
     POST /api/notion/exchange    → Notion OAuth code → token swap
   ================================================================ */

'use strict';
require('dotenv').config();

const express  = require('express');
const cors     = require('cors');
const FormData = require('form-data');

// node-fetch v3 is ESM-only; use a dynamic import wrapper
let _fetch;
async function getFetch() {
  if (!_fetch) {
    const mod = await import('node-fetch');
    _fetch = mod.default;
  }
  return _fetch;
}

const app  = express();
const PORT = process.env.PORT || 3001;

// ── Middleware ───────────────────────────────────────────────────
app.use(cors({
  // Allow Chrome extensions and localhost during dev
  origin: (origin, cb) => {
    if (
      !origin ||                          // same-origin / Postman
      origin.startsWith('chrome-extension://') ||
      origin.startsWith('http://localhost') ||
      origin.startsWith('http://127.0.0.1')
    ) {
      cb(null, true);
    } else {
      cb(new Error('CORS: origin not allowed — ' + origin));
    }
  },
  methods: ['GET', 'POST'],
}));

// Screenshots can be a few MB as base64
app.use(express.json({ limit: '15mb' }));

// ── Health Check ─────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'Scrnee Backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

// ── Route: OCR ───────────────────────────────────────────────────
// POST /api/ocr
// Body: { dataUrl: "data:image/jpeg;base64,..." }
// Returns: { text: "extracted text..." }
app.post('/api/ocr', async (req, res) => {
  const { dataUrl } = req.body;

  if (!dataUrl) {
    return res.status(400).json({ error: 'dataUrl is required' });
  }
  if (!process.env.OCR_API_KEY) {
    return res.status(500).json({ error: 'OCR_API_KEY not configured on server' });
  }

  try {
    const fetch    = await getFetch();
    const base64   = dataUrl.split(',')[1];
    const mimeType = dataUrl.split(';')[0].split(':')[1] || 'image/jpeg';

    // Build multipart form for OCR.space
    const form = new FormData();
    form.append('apikey',            process.env.OCR_API_KEY);
    form.append('base64Image',       `data:${mimeType};base64,${base64}`);
    form.append('language',          'eng');
    form.append('isOverlayRequired', 'false');
    form.append('detectOrientation', 'true');
    form.append('scale',             'true');
    form.append('OCREngine',         '2');

    console.log('[OCR] Sending screenshot to OCR.space...');

    const response = await fetch('https://api.ocr.space/parse/image', {
      method:  'POST',
      headers: form.getHeaders(),
      body:    form,
    });

    if (!response.ok) {
      throw new Error(`OCR.space responded with HTTP ${response.status}`);
    }

    const result = await response.json();

    if (result.IsErroredOnProcessing) {
      throw new Error(result.ErrorMessage?.[0] || 'OCR.space processing error');
    }

    const text = result.ParsedResults
      ?.map(r => r.ParsedText)
      .join('\n')
      .trim() || '';

    console.log(`[OCR] Success — extracted ${text.length} chars`);
    res.json({ text });

  } catch (err) {
    console.error('[OCR] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Route: Classify ──────────────────────────────────────────────
// POST /api/classify
// Body: { ocrText, domText, note, timezone, timezoneOffset, localTime }
// Returns: { type, title, details, datetime }
app.post('/api/classify', async (req, res) => {
  const { ocrText, domText, note, timezone, timezoneOffset, localTime } = req.body;

  if (!process.env.GROQ_API_KEY) {
    return res.status(500).json({ error: 'GROQ_API_KEY not configured on server' });
  }

  const SYSTEM_PROMPT = `You are a classifier. Given OCR text from a screenshot and a user note, classify the content as exactly one of: meeting, task, or note.

Rules:
- meeting: any scheduling intent, video call link, invite, calendar event
- task: a to-do, action item, reminder, or something to complete
- note: information, reference, article, or general content to save

Respond ONLY with valid JSON. No markdown, no explanation.

Format:
{
  "type": "meeting" | "task" | "note",
  "title": "short descriptive title",
  "details": "summary of the content",
  "datetime": "ISO 8601 with timezone offset (e.g. 2026-05-01T23:50:00+05:30) or null"
}`;

  const tz     = timezone       || 'UTC';
  const tzOff  = timezoneOffset || '+00:00';
  const now    = localTime      || new Date().toLocaleString();

  const userMessage =
`USER TIMEZONE: ${tz} (UTC${tzOff})
CURRENT LOCAL TIME: ${now}

OCR TEXT FROM SCREENSHOT:
${(ocrText || '').substring(0, 3000) || '(none)'}

DOM TEXT:
${(domText || '').substring(0, 2500) || '(none)'}

USER NOTE: ${note || '(none)'}

IMPORTANT: If you extract a datetime, return it as ISO 8601 with the user's timezone offset (e.g. "2026-05-01T23:50:00${tzOff}"). Never return a datetime without a timezone offset.`;

  try {
    const fetch = await getFetch();

    console.log('[Classify] Calling Groq LLM...');

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model:       'llama-3.3-70b-versatile',
        temperature: 0.05,
        max_tokens:  256,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user',   content: userMessage   },
        ],
      }),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(`Groq API ${response.status}: ${err.error?.message}`);
    }

    const data = await response.json();
    const raw  = data.choices[0].message.content;
    console.log('[Classify] Groq raw output:', raw);

    // Strip accidental markdown fences and extract outermost { ... }
    let clean = raw.replace(/```json/gi, '').replace(/```/gi, '').trim();
    const first = clean.indexOf('{');
    const last  = clean.lastIndexOf('}');
    if (first !== -1 && last >= first) clean = clean.substring(first, last + 1);

    const result = JSON.parse(clean);
    console.log('[Classify] Parsed result:', result);
    res.json(result);

  } catch (err) {
    console.error('[Classify] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Route: Notion OAuth Token Exchange ───────────────────────────
// POST /api/notion/exchange
// Body: { code: "auth_code_from_notion", redirectUri: "chrome-extension://..." }
// Returns: { accessToken, workspaceName, workspaceId }
app.post('/api/notion/exchange', async (req, res) => {
  const { code, redirectUri } = req.body;

  if (!code)        return res.status(400).json({ error: 'code is required' });
  if (!redirectUri) return res.status(400).json({ error: 'redirectUri is required' });

  if (!process.env.NOTION_CLIENT_ID || !process.env.NOTION_CLIENT_SECRET) {
    return res.status(500).json({ error: 'Notion credentials not configured on server' });
  }
  if (process.env.NOTION_CLIENT_SECRET === 'your_notion_client_secret_here') {
    return res.status(500).json({
      error: 'Notion CLIENT_SECRET is a placeholder — update it in .env with your real secret from notion.so/my-integrations'
    });
  }

  try {
    const fetch = await getFetch();

    // Notion requires Basic Auth with base64(clientId:clientSecret)
    const credentials = Buffer.from(
      `${process.env.NOTION_CLIENT_ID}:${process.env.NOTION_CLIENT_SECRET}`
    ).toString('base64');

    console.log('[Notion] Exchanging auth code for access token...');

    const response = await fetch('https://api.notion.com/v1/oauth/token', {
      method:  'POST',
      headers: {
        'Authorization':   `Basic ${credentials}`,
        'Content-Type':    'application/json',
        'Notion-Version':  '2022-06-28',
      },
      body: JSON.stringify({
        grant_type:   'authorization_code',
        code:         code,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error_description || err.error || 'Notion token exchange failed');
    }

    const data = await response.json();
    console.log('[Notion] Token exchange successful, workspace:', data.workspace_name);

    res.json({
      accessToken:   data.access_token,
      workspaceName: data.workspace_name,
      workspaceId:   data.workspace_id,
      botId:         data.bot_id,
    });

  } catch (err) {
    console.error('[Notion] Exchange error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── 404 Handler ──────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// ── Global Error Handler ─────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[Server] Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start (local dev only — Vercel handles this in production) ──
if (process.env.VERCEL !== '1') {
  app.listen(PORT, () => {
    console.log(`\n🚀 Scrnee backend running on http://localhost:${PORT}`);
    console.log(`   Routes:`);
    console.log(`   GET  http://localhost:${PORT}/`);
    console.log(`   POST http://localhost:${PORT}/api/ocr`);
    console.log(`   POST http://localhost:${PORT}/api/classify`);
    console.log(`   POST http://localhost:${PORT}/api/notion/exchange\n`);
  });
}

// ── Export for Vercel serverless ─────────────────────────────────
module.exports = app;
