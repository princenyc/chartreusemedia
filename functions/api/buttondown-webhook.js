// POST /api/buttondown-webhook
// Buttondown tells us when a subscriber confirms or unsubscribes, so the
// D1 list stays accurate. Requests must carry a valid HMAC signature.
//
// Bindings:
//   DB                         D1 database
//   BUTTONDOWN_WEBHOOK_SECRET  secret, the signing key set on the Buttondown webhook
//   BUTTONDOWN_API_KEY         secret, used to look up an email when the ID is unknown

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export async function onRequestPost({ request, env }) {
  const raw = await request.text();

  if (!env.BUTTONDOWN_WEBHOOK_SECRET) return new Response('webhook secret not set', { status: 500 });
  const ok = await verify(raw, request.headers.get('x-buttondown-signature'), env.BUTTONDOWN_WEBHOOK_SECRET);
  if (!ok) return new Response('bad signature', { status: 401 });

  let event;
  try { event = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }

  const type = event.event_type;
  const buttondownId = event.data?.subscriber;
  if (!buttondownId || !['subscriber.confirmed', 'subscriber.unsubscribed'].includes(type)) {
    return new Response('ignored', { status: 200 });
  }

  let row = await env.DB.prepare('SELECT id FROM subscribers WHERE buttondown_id = ?').bind(buttondownId).first();

  // Unknown ID: look the subscriber up in Buttondown and match on email.
  if (!row && env.BUTTONDOWN_API_KEY) {
    const email = await lookupEmail(env, buttondownId);
    if (email) {
      row = await env.DB.prepare('SELECT id FROM subscribers WHERE email = ?').bind(email).first();
      if (!row) {
        // Signed up somewhere other than this site. Add them so D1 holds the full list.
        row = await env.DB.prepare(
          `INSERT INTO subscribers (email, source, buttondown_sync) VALUES (?, 'buttondown', 'ok') RETURNING id`
        ).bind(email).first();
      }
      await env.DB.prepare('UPDATE subscribers SET buttondown_id = ? WHERE id = ?').bind(buttondownId, row.id).run();
    }
  }
  if (!row) return new Response('subscriber not found', { status: 200 });

  if (type === 'subscriber.confirmed') {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE subscribers SET status = 'active', confirmed_at = COALESCE(confirmed_at, ${NOW}),
           unsubscribed_at = NULL, updated_at = ${NOW} WHERE id = ?`
      ).bind(row.id),
      env.DB.prepare(
        `INSERT INTO subscriptions (subscriber_id, product) VALUES (?, 'sunday_roundup')
         ON CONFLICT (subscriber_id, product) DO UPDATE SET status = 'active', updated_at = ${NOW}`
      ).bind(row.id),
    ]);
  } else {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ${NOW}, updated_at = ${NOW} WHERE id = ?`
      ).bind(row.id),
      env.DB.prepare(
        `UPDATE subscriptions SET status = 'canceled', updated_at = ${NOW}
         WHERE subscriber_id = ? AND product = 'sunday_roundup'`
      ).bind(row.id),
    ]);
  }

  return new Response('ok', { status: 200 });
}

export function onRequest() {
  return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
}

async function verify(raw, header, secret) {
  if (!header) return false;
  const given = header.replace(/^sha256=/, '').trim().toLowerCase();
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const expected = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function lookupEmail(env, id) {
  try {
    const base = (env.BUTTONDOWN_API_URL || 'https://api.buttondown.com/v1/subscribers').replace(/\/$/, '');
    const res = await fetch(`${base}/${encodeURIComponent(id)}`, {
      headers: { authorization: `Token ${env.BUTTONDOWN_API_KEY}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.email_address ? String(data.email_address).toLowerCase() : null;
  } catch {
    return null;
  }
}
