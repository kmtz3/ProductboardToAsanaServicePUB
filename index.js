// index.js
import express from 'express';
import axios from 'axios';
import axiosRetryImport from 'axios-retry';
import * as crypto from 'node:crypto';

process.on('uncaughtException', (e) => { console.error('UNCAUGHT EXCEPTION', e); });
process.on('unhandledRejection', (e) => { console.error('UNHANDLED REJECTION', e); });

const axiosRetry = axiosRetryImport.default ?? axiosRetryImport;

const app = express();
const port = Number(process.env.PORT) || 8080;

// ===== Env vars =====
const PB_TOKEN = process.env.PRODUCTBOARD_API_TOKEN;
const PB_ACTION_AUTH = (process.env.PB_ACTION_AUTH || '').trim();
const PB_PLUGIN_INTEGRATION_ID = process.env.PB_PLUGIN_INTEGRATION_ID;
const ASANA_PAT = (process.env.ASANA_PAT || '').trim();
const ASANA_PROJECT_GID = process.env.ASANA_PROJECT_GID;
const ASANA_CF_PB_URL_GID = process.env.ASANA_CF_PB_URL_GID; // text field for PB URL
let ASANA_WEBHOOK_SECRET = (process.env.ASANA_WEBHOOK_SECRET || '').trim() || null;

const required = [
  ['PRODUCTBOARD_API_TOKEN', PB_TOKEN],
  ['PB_ACTION_AUTH', PB_ACTION_AUTH],
  ['ASANA_PAT', ASANA_PAT],
  ['ASANA_PROJECT_GID', ASANA_PROJECT_GID],
  ['ASANA_CF_PB_URL_GID', ASANA_CF_PB_URL_GID],
  ['PB_PLUGIN_INTEGRATION_ID', PB_PLUGIN_INTEGRATION_ID],
];

for (const [name, value] of required) {
  if (!value) {
    console.error(`❌ Missing required env var: ${name}`);
    process.exit(1);
  }
}

// ===== Axios clients & retry =====
const pb = axios.create({
  baseURL: 'https://api.productboard.com',
  headers: {
    'X-Version': '1',
    'Authorization': `Bearer ${PB_TOKEN}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

const asana = axios.create({
  baseURL: 'https://app.asana.com/api/1.0',
  headers: {
    'Authorization': `Bearer ${ASANA_PAT}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

// ===== Retry policies =====
axiosRetry(axios, { retries: 3, retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (e) => e.response && e.response.status >= 500 });

axiosRetry(pb, { retries: 3, retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (e) => e.response && e.response.status >= 500 });

axiosRetry(asana, { retries: 3, retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (e) => e.response && e.response.status >= 500 });

// ===== Helpers =====
function shortErr(err) {
  if (err?.response) return `${err.response.status} ${JSON.stringify(err.response.data)}`;
  return String(err);
}

function clip(s, n) { return String(s || '').slice(0, n); }

function connectedBody({ targetUrl, color, label, hoverLabel, tooltip }) {
  return {
    data: {
      connection: {
        state: 'connected',
        label:      clip(label      || 'To Do',        20), // ≤20
        hoverLabel: clip(hoverLabel || 'Asana task',   20), // ≤20
        tooltip:    clip(tooltip    || 'Linked to Asana', 50), // ≤50
        color:      color ?? undefined, // gray|blue|green|yellow|orange|red|purple
        targetUrl,
      },
    },
  };
}

function connectionBody(state) {
  return { data: { connection: { state } } };
}

function mapAsanaToPbColor(status) {
  if (status === 'completed') return 'green';
  if (status === 'todo')      return 'red';
  return 'yellow';
}

function isAuthOk(req) {
  const expected = (PB_ACTION_AUTH || '').trim();
  if (!expected) return false;
  const got = String(req.headers['authorization'] || '').trim();
  // Accept either bare token, Bearer <token>, or Token <token>
  const gotNoScheme = got.replace(/^(Bearer|Token)\s+/i, '').trim();
  return got === expected || gotNoScheme === expected;
}

function asanaTaskUrl(taskGid) {
  return `https://app.asana.com/0/${ASANA_PROJECT_GID}/${taskGid}`;
}

// Extract Asana task GID from a targetUrl like
// https://app.asana.com/0/<projectGid>/<taskGid>[optional trailing slash or query]
function extractAsanaTaskGidFromUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    // Expect path segments: ['', '0', '<project>', '<task>'] (possibly more)
    const parts = u.pathname.split('/').filter(Boolean);
    // Find the last purely numeric segment with length >= 10 (Asana GIDs are long numbers)
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/^\d{10,}$/.test(parts[i])) return parts[i];
    }
    // Fallback regex if URL parsing above fails to catch
    const m = String(url).match(/(?:\/|=)(\d{10,})(?:[\/?#]|$)/);
    return m ? m[1] : null;
  } catch (_) {
    const m = String(url).match(/(?:\/|=)(\d{10,})(?:[\/?#]|$)/);
    return m ? m[1] : null;
  }
}

async function putConnection(urlOrPath, body) {
  const path = urlOrPath.startsWith('http')
    ? urlOrPath.replace('https://api.productboard.com', '')
    : urlOrPath;
  try {
    const r = await pb.put(path, body);
    console.log('✅ PB PUT OK', r.status);
    return r;
  } catch (e) {
    console.error('❌ PB PUT FAIL', shortErr(e));
    throw e;
  }
}

// ===== Body parsers =====
// IMPORTANT: do NOT install a global json parser before /asana-webhook,
// otherwise you lose raw body for signature verification.
const json = express.json(); // general per-route
const asanaRaw = express.raw({ type: '*/*' }); // capture exact bytes


// ===== Health & probe =====
app.get('/', (_req, res) => res.status(200).send('ok'));
app.get('/healthz', (_req, res) => res.status(200).send('ok'));

// ===== PB probe for webhooks =====
app.get('/pb-plugin', (req, res) => {
  const token = req.query.validationToken || req.query.validationtoken;
  if (token) return res.status(200).send(token);
  return res.status(404).send('Not found');
});


// ===== Debugger =====
// To check service health
// ****************************************
app.get('/debugz', (_req, res) => {
  res.json({
    PB_PLUGIN_INTEGRATION_ID,
    ASANA_PROJECT_GID,
    ASANA_CF_PB_URL_GID,
    hasPbToken: Boolean(PB_TOKEN),
    hasAsanaPat: Boolean(ASANA_PAT),
  });
});



// ===== PB Plugin Integration Action =====
// This is the main logic for any calls received from PB > Service
// ****************************************
app.post('/pb-plugin', json, async (req, res) => {
  if (!isAuthOk(req)) return res.status(401).send('Unauthorized');

  // 🔎 Log incoming headers (redacted)
  const h = req.headers || {};
  console.log('📬 PB headers (redacted):', JSON.stringify({
    'user-agent': h['user-agent'],
    'x-forwarded-for': h['x-forwarded-for'],
    'x-request-id': h['x-request-id'] || h['x-cloud-trace-context'] || null,
    'x-pb-*': Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('x-pb-'))),
  }));

  const payload       = req.body?.data || req.body || {};
  const trigger       = payload?.trigger;
  const featureId     = payload?.feature?.id;
  const integrationId = payload?.integrationId;
  const pbLink        = payload?.feature?.links?.html || '';
  const connectionUrl = payload?.links?.connection
    || (integrationId && featureId
        ? `/plugin-integrations/${integrationId}/connections/${featureId}`
        : null);

  if (!trigger || !featureId || !integrationId || !connectionUrl) {
    return res.status(400).json({ error: 'Missing trigger/featureId/integrationId' });
  }

  // tiny local helper to avoid typos
  const progressBody = () => ({ data: { connection: { state: 'progress' } } });

  try {
    if (trigger === 'button.push') {
      console.log('🟢 PB /pb-plugin trigger received:', trigger, 'payload:', JSON.stringify(payload));

      // 1) Immediately tell PB we are working, so UI does not show FAIL
      try {
        res.status(200).json(progressBody());
        console.log('⏩ Responded with progress to PB.');
      } catch (e) {
        console.error('❌ Failed to respond progress:', shortErr(e));
      }

      // 2) Do the Asana work asynchronously and then flip to connected
      (async () => {
        try {
          const task = await createAsanaTaskFromFeature(
            featureId,
            pbLink,
            (payload?.triggeredByUser || {}),
            true // noRetry for faster first create
          );

          const successBody = connectedBody({
            targetUrl: asanaTaskUrl(task.gid),
            color: 'red',
            label: 'To Do',
            hoverLabel: `${String(task.gid).slice(-19)}`, // ≤20 chars
            tooltip: `${task.gid} (todo)`,
          });

          await putConnection(connectionUrl, successBody);
          console.log('✅ PB connection updated to connected.');
        } catch (e) {
          console.error('❌ Async create/link error after progress:', shortErr(e));
          try {
            await putConnection(connectionUrl, {
              data: { connection: { state: 'error', message: 'Asana sync failed' } },
            });
          } catch (e2) {
            console.error('Failed to set PB error state:', shortErr(e2));
          }
        }
      })();

      // IMPORTANT: we already responded above — no more writes to `res` here
      return;
    }

    if (trigger === 'button.unlink' || trigger === 'button.dismiss') {
      console.log('⛓️‍💥 PB unlink/dismiss branch invoked with payload:', JSON.stringify(payload));
      try {
        const connectionDetails = await pb.get(connectionUrl);
        const targetUrl = connectionDetails.data?.data?.connection?.targetUrl;
        const asanaTaskGid = extractAsanaTaskGidFromUrl(targetUrl);
        console.log('🎯 Unlink flow: targetUrl', targetUrl, 'extracted taskGid', asanaTaskGid);

        if (!ASANA_CF_PB_URL_GID) {
          console.warn('⚠️ Unlink flow: ASANA_CF_PB_URL_GID not set; skipping Asana clear.');
        } else if (!asanaTaskGid) {
          console.warn('⚠️ Unlink flow: could not extract Asana task GID from targetUrl; skipping Asana clear.');
        } else {
          await asana.put(`/tasks/${asanaTaskGid}`, {
            data: { custom_fields: { [ASANA_CF_PB_URL_GID]: null } },
          });
          console.log(`🧹 Cleared PB URL custom field (${ASANA_CF_PB_URL_GID}) on Asana task ${asanaTaskGid}.`);
        }
      } catch (e) {
        console.error('❌ Failed to clear Asana custom field during unlink:', shortErr(e));
      }

      await putConnection(connectionUrl, { data: { connection: { state: 'initial' } } });
      res.status(200).json({ data: { connection: { state: 'initial' } } });
      console.log('♻️ PB connection reset to initial.');
      return;
    }

    // Unknown trigger
    res.status(400).json({ error: 'Unknown trigger' });
  } catch (err) {
    console.error('Action processing error:', shortErr(err));
    try {
      await putConnection(connectionUrl, {
        data: { connection: { state: 'error', message: 'Asana sync failed' } },
      });
    } catch (e2) {
      console.error('Failed to set PB error state:', shortErr(e2));
    }
    res.status(500).json({ error: '❌ Asana sync failed' });
  }
});


// ===== Asana Webhook (handshake + signature verify + event filter) =====
// This is the main logic for any calls received from Asana > Service
// ***********************************************************************
app.post('/asana-webhook', asanaRaw, async (req, res) => {
  // 1) Handshake
  const hookSecret = req.headers['x-hook-secret'];
  if (hookSecret) {
    ASANA_WEBHOOK_SECRET = hookSecret;
    console.log('ASANA HANDSHAKE RECEIVED. Set this as your ASANA_WEBHOOK_SECRET env var:', hookSecret);
    res.set('X-Hook-Secret', hookSecret);
    return res.status(200).end();
  }

  // 2) Always echo back the secret
  const echoSecret = (process.env.ASANA_WEBHOOK_SECRET || ASANA_WEBHOOK_SECRET || '').trim();
  if (echoSecret) res.set('X-Hook-Secret', echoSecret);

  // 3) Verify signature BEFORE parsing JSON
  try {
    const sigHeader = String(req.headers['x-hook-signature'] || '').trim();
    const secret = (process.env.ASANA_WEBHOOK_SECRET || ASANA_WEBHOOK_SECRET || '').trim();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');

    console.log('Asana verify flags', {
      haveSecret: Boolean(secret), haveSig: Boolean(sigHeader), haveRaw: Boolean(raw.length)
    });

    if (!secret || !sigHeader || !raw.length) {
      console.warn('Asana webhook: skipping verification due to missing secret/signature/body.');
      res.status(200).end(); // acknowledge but do nothing
      return;
    }

    // Compute digests
    const h256 = crypto.createHmac('sha256', secret).update(raw).digest();
    const h384 = crypto.createHmac('sha384', secret).update(raw).digest();

    // Encodings to try
    const b64   = (buf) => buf.toString('base64');
    const b64u  = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const hex   = (buf) => buf.toString('hex');

    const candidates = new Set([
      b64(h256), b64(h384),
      b64u(h256), b64u(h384),
      hex(h256), hex(h384)
    ]);

    // Normalize header (strip possible "sha256=" etc.)
    const normalized = sigHeader.replace(/^sha(256|384)=/i, '');

    let ok = false;
    for (const cand of candidates) {
      if (cand.length === normalized.length) {
        const a = Buffer.from(cand);
        const b = Buffer.from(normalized);
        try {
          if (crypto.timingSafeEqual(a, b)) { ok = true; break; }
        } catch (_) { /* length mismatch */ }
      }
      // Also try as base64 bytes compare
      try {
        const a = Buffer.from(cand, 'base64');
        const b = Buffer.from(normalized, 'base64');
        if (a.length && a.length === b.length && crypto.timingSafeEqual(a, b)) { ok = true; break; }
      } catch (_) {}
    }

    if (!ok) {
      console.warn('Asana webhook: signature mismatch');
      res.status(200).end(); // acknowledge delivery but don’t process
      return;
    }

    console.log('✳️ Asana webhook: signature verified');
  } catch (e) {
    console.error('Asana webhook: signature verify error', shortErr(e));
    res.status(200).end();
    return;
  }

  // 4) Now safely parse JSON and process events
  let bodyJson;
  try {
    bodyJson = JSON.parse(req.body.toString('utf8'));
  } catch {
    res.status(200).end();
    return;
  }

const ALLOWED_ASANA_ACTIONS = new Set(['changed']);

try {
  const events = Array.isArray(bodyJson?.events) ? bodyJson.events : [];
  for (const ev of events) {
    const res = ev?.resource;
    const parent = ev?.parent;

    // breadcrumb
    console.log(`🧭 Event: action=${ev?.action} resType=${res?.resource_type} res=${res?.gid} parent=${parent?.gid || '-'}`);

    // action filter (use the top-level set)
    if (!ALLOWED_ASANA_ACTIONS.has(ev?.action)) {
      console.log(`↷ Skip ${res?.gid || 'unknown'}: action=${ev?.action}`);
      continue;
    }

    // resolve task gid
    let taskGid = null;
    if (res?.resource_type === 'task') {
      taskGid = res.gid;
    } else if (res?.resource_type === 'story' && parent?.resource_type === 'task') {
      taskGid = parent.gid;
    } else {
      console.log(`↷ Skip: unsupported resource_type=${res?.resource_type} (gid=${res?.gid})`);
      continue;
    }
    if (!taskGid) { console.log('↷ Skip: could not resolve taskGid'); continue; }

    // fetch task state + CFs
    const r = await asana.get(`/tasks/${taskGid}`, { params: { opt_fields: 'completed,custom_fields' } });
    const t = r.data?.data;
    if (!t) { console.log(`↷ Skip ${taskGid}: no task payload`); continue; }

    // PB URL CF
    const pbUrlCf = (t.custom_fields || []).find(cf => cf?.gid === ASANA_CF_PB_URL_GID);
    const pbUrl = pbUrlCf?.text_value || '';
    if (!pbUrl) { console.log(`↷ Skip ${taskGid}: no PB URL in CF ${ASANA_CF_PB_URL_GID}`); continue; }

    // feature id (allow entity-detail + singular/plural)
    let m = pbUrl.match(/\/(?:entity-detail\/)?feature[s]?\/([0-9a-f-]{36})/i);
    const featureId = m ? m[1] : null;
    if (!featureId) { console.log(`↷ Skip ${taskGid}: could not extract PB feature id from ${pbUrl}`); continue; }

    // build + PUT
    const isDone = !!t.completed;
    const integrationId = PB_PLUGIN_INTEGRATION_ID;
    if (!integrationId) { console.log('↷ Skip: PB_PLUGIN_INTEGRATION_ID missing (caught at boot)'); continue; }

    const connectionPath = `/plugin-integrations/${integrationId}/connections/${featureId}`;
    await putConnection(connectionPath, connectedBody({
      targetUrl: asanaTaskUrl(taskGid),
      color: isDone ? 'green' : 'red',
      label: isDone ? 'Done' : 'To Do',
      hoverLabel: `${String(taskGid).slice(-19)}`,
      tooltip: `${taskGid} (${isDone ? 'completed' : 'todo'})`,
    }));
    console.log(`✅ Updated PB connection for feature ${featureId} from Asana webhook.`);
  }
} catch (err) {
  console.error('Asana webhook processing error:', shortErr(err));
}

  // Always 200 OK to stop retries
  res.status(200).end();
});

// ===== Asana <-> PB helpers =====
async function createAsanaTaskFromFeature(featureId, pbLinkHtml, requestedBy = {}, noRetry = false) {
  const f = await pb.get(`/features/${featureId}`);
  const feature = f.data?.data || {};
  const taskName = feature.name ? `[PB] ${feature.name}` : `[PB] Feature ${featureId}`;

  // Notes: only the stripped feature description plus a requester line
  const desc = feature.description ? stripHtml(feature.description) : '';
  const requesterName = (requestedBy && requestedBy.name) ? String(requestedBy.name).trim() : '';
  const requesterEmail = (requestedBy && requestedBy.email) ? String(requestedBy.email).trim() : '';
  let requesterLine = '';
  if (requesterName && requesterEmail) requesterLine = `\n\nRequested by: ${requesterName} <${requesterEmail}>`;
  else if (requesterName) requesterLine = `\n\nRequested by: ${requesterName}`;
  else if (requesterEmail) requesterLine = `\n\nRequested by: <${requesterEmail}>`;
  const notes = `${desc}${requesterLine}`.trim();

  // Dates:
  // - due_on: PB timeframe.endDate if valid and >= today, else today+14
  // - start_on: today by default, but never after due_on; if it would be, omit start_on
  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  const validYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

  const pbEnd = feature?.timeframe?.endDate;
  let dueOnDate;
  if (pbEnd && validYmd(pbEnd)) {
    const end = new Date(pbEnd + 'T00:00:00Z');
    if (end >= new Date(iso(today) + 'T00:00:00Z')) {
      dueOnDate = end;
    }
  }
  if (!dueOnDate) {
    const d = new Date(today);
    d.setDate(d.getDate() + 14);
    dueOnDate = d;
  }
  const due_on = iso(dueOnDate);

  // start_on defaults to today, but only include if it is <= due_on
  const start_on_candidate = iso(today);
  const includeStartOn = new Date(start_on_candidate + 'T00:00:00Z') <= new Date(due_on + 'T00:00:00Z');

  const reqCfg = noRetry ? { 'axios-retry': { retries: 0 } } : undefined;

  const taskData = {
    name: taskName,
    projects: [ASANA_PROJECT_GID],
    notes,
    due_on,
    ...(includeStartOn ? { start_on: start_on_candidate } : {}),
  };

  const createRes = await asana.post('/tasks', { data: taskData }, reqCfg);

  const task = createRes.data.data;

  if (ASANA_CF_PB_URL_GID && pbLinkHtml) {
    asana.put(`/tasks/${task.gid}`, { data: { custom_fields: { [ASANA_CF_PB_URL_GID]: pbLinkHtml } } })
      .catch(e => console.warn('Could not set PB URL field:', shortErr(e)));
  }
  return { gid: task.gid, statusText: 'todo' };
}
  
async function fetchAsanaTaskStatus(taskGid) {
  try {
    const r = await asana.get(`/tasks/${taskGid}`, { params: { opt_fields: 'completed' } });
    return r.data?.data?.completed ? 'completed' : 'todo';
  } catch (err) {
    console.warn('fetchAsanaTaskStatus error:', shortErr(err));
    return 'todo';
  }
}

// No persistence yet; keep unlink no-op
async function clearAsanaPbUrlForFeature(_featureId) { return; }

// ===== Utils =====
function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .trim();
}

// ===== Start server =====
app.listen(port, '0.0.0.0', () => {
  console.log(`Server running on 0.0.0.0:${port}`);
});

// Safety: log crashes
process.on('unhandledRejection', (e) => console.error('UNHANDLED REJECTION', e));
process.on('uncaughtException', (e) => console.error('UNCAUGHT EXCEPTION', e));
