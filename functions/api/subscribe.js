// POST /api/subscribe
// Saves the subscriber to D1 first, then pushes them to Buttondown.
// D1 is the list of record. If Buttondown fails, the row stays with
// buttondown_sync = 'failed' and the next signup with that email retries.
//
// Bindings (Cloudflare Pages > Settings > Bindings / Variables and Secrets):
//   DB                  D1 database
//   BUTTONDOWN_API_KEY  secret
//   BUTTONDOWN_TAG      optional, e.g. 'sunday-roundup' (needs a Buttondown plan with tags)

const BUTTONDOWN_URL = 'https://api.buttondown.com/v1/subscribers';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function onRequestPost({ request, env }) {
  const wantsJson = (request.headers.get('accept') || '').includes('application/json');
  const reply = (status, code) => respond(wantsJson, status, code);

  let form;
  try {
    form = await readBody(request);
  } catch {
    return reply(400, 'invalid');
  }

  // Honeypot. Real visitors never see or fill this field.
  if (form.company) return reply(200, 'ok');

  const email = String(form.email || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return reply(400, 'invalid');

  if (!env.DB) return reply(500, 'error');

  const referrer = clip(form.referrer || request.headers.get('referer'), 500);
  const meta = {
    source: clip(form.source, 50) || 'homepage',
    referrer,
    utm_source: clip(form.utm_source, 100),
    utm_medium: clip(form.utm_medium, 100),
    utm_campaign: clip(form.utm_campaign, 100),
    country: request.cf?.country || null,
  };

  // 1. Own the record.
  let row;
  try {
    row = await env.DB.prepare('SELECT id, status, buttondown_sync FROM subscribers WHERE email = ?')
      .bind(email).first();

    if (!row) {
      row = await env.DB.prepare(
        `INSERT INTO subscribers (email, source, referrer, utm_source, utm_medium, utm_campaign, country)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING id, status, buttondown_sync`
      ).bind(email, meta.source, meta.referrer, meta.utm_source, meta.utm_medium, meta.utm_campaign, meta.country)
        .first();
    }

    await env.DB.prepare(
      `INSERT INTO subscriptions (subscriber_id, product) VALUES (?, 'sunday_roundup')
       ON CONFLICT (subscriber_id, product) DO UPDATE SET status = 'active', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    ).bind(row.id).run();
  } catch (err) {
    console.error('d1 write failed', err);
    return reply(500, 'error');
  }

  // Confirmed and already in Buttondown. Nothing to do.
  if (row.status === 'active' && row.buttondown_sync === 'ok') return reply(200, 'already');
  // Already sent to Buttondown, still waiting on the confirmation click.
  // Skip the API call to save the daily request quota.
  if (row.status === 'pending' && row.buttondown_sync === 'ok') return reply(200, 'ok');

  // 2. Push to Buttondown.
  const resubscribe = row.status === 'unsubscribed';
  const result = await pushToButtondown(env, email, meta, request, resubscribe);

  try {
    if (result.ok) {
      await env.DB.prepare(
        `UPDATE subscribers SET
           buttondown_sync = 'ok', buttondown_error = NULL,
           buttondown_id = COALESCE(?, buttondown_id),
           status = CASE WHEN status = 'unsubscribed' THEN 'pending' ELSE status END,
           unsubscribed_at = CASE WHEN status = 'unsubscribed' THEN NULL ELSE unsubscribed_at END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(result.id || null, row.id).run();
    } else {
      await env.DB.prepare(
        `UPDATE subscribers SET buttondown_sync = 'failed', buttondown_error = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(clip(result.error, 500), row.id).run();
    }
  } catch (err) {
    console.error('d1 sync update failed', err);
  }

  // Buttondown judged the address undeliverable. Tell the visitor.
  if (!result.ok && result.badEmail) return reply(400, 'invalid');

  // Any other Buttondown failure: the address is saved in D1, so the
  // visitor still gets a success message. Check failed rows (see README).
  return reply(200, 'ok');
}

export function onRequest() {
  return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
}

async function pushToButtondown(env, email, meta, request, resubscribe) {
  if (!env.BUTTONDOWN_API_KEY) return { ok: false, error: 'BUTTONDOWN_API_KEY not set' };

  const body = {
    email_address: email,
    metadata: { source: meta.source },
  };
  // Tags need a Buttondown plan that includes them. Off unless set.
  if (env.BUTTONDOWN_TAG) body.tags = [env.BUTTONDOWN_TAG];
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) body.ip_address = ip;
  if (meta.referrer) body.referrer_url = meta.referrer;
  if (meta.utm_source) body.utm_source = meta.utm_source;
  if (meta.utm_medium) body.utm_medium = meta.utm_medium;
  if (meta.utm_campaign) body.utm_campaign = meta.utm_campaign;

  const headers = {
    authorization: `Token ${env.BUTTONDOWN_API_KEY}`,
    'content-type': 'application/json',
  };
  if (resubscribe) {
    // Sends a fresh confirmation email to someone who unsubscribed before.
    headers['x-buttondown-collision-behavior'] = 'add';
    body.type = 'unactivated';
  }

  let res, text;
  try {
    res = await fetch(env.BUTTONDOWN_API_URL || BUTTONDOWN_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    text = await res.text();
  } catch (err) {
    return { ok: false, error: `network: ${err.message}` };
  }

  let data = {};
  try { data = JSON.parse(text); } catch {}

  if (res.ok) return { ok: true, id: data.id };

  const code = String(data.code || data.detail || text || '');
  // Already in Buttondown. Treat as synced.
  if (/already_exists/.test(code)) return { ok: true };
  if (/email_invalid|email_blocked/.test(code)) return { ok: false, badEmail: true, error: `${res.status} ${code}` };
  return { ok: false, error: `${res.status} ${code}` };
}

async function readBody(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) return await request.json();
  const fd = await request.formData();
  return Object.fromEntries([...fd.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']));
}

function respond(wantsJson, status, code) {
  if (wantsJson) {
    return new Response(JSON.stringify({ ok: status < 400, code }), {
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }
  // No-JavaScript fallback: send the visitor back to the homepage with a status.
  return new Response(null, { status: 303, headers: { location: `/?signup=${code}#signup` } });
}

function clip(value, max) {
  if (value == null || value === '') return null;
  return String(value).slice(0, max);
}
