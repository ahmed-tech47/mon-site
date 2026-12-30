// AHMED STORE — Edge Function centrale (garde-barrière serveur)
// Toutes les écritures sensibles passent ici. La clé publique du site ne peut
// plus rien écrire directement dans Supabase (RLS : lecture seule pour anon).
//
// Actions :
//   login             { username, password }                       -> { token, username, isDefault }
//   save-state        { token, payload }                           -> enregistre le catalogue/config
//   list-orders       { token }                                    -> commandes (admin)
//   update-order      { token, id, deposit_status, ... }           -> statuts paiement (admin)
//   delete-order      { token, id }                                -> supprime une commande (admin)
//   save-credentials  { token, username, password }                -> identifiants admin (hachés)
//   submit-order      { order, validation_source }                 -> brouillon ou commande validée
//   declare-payment   { id, customerKey, part }                     -> client déclare un paiement
//   upload-image      { token, path, contentType, base64 }         -> envoi d'image via le service role

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SESSION_SECRET = Deno.env.get('ADMIN_SESSION_SECRET') ?? '';
const STORE_TABLE = 'store-data';
const STORE_ROW = 'main';
const BUCKET = 'store-images';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REQUEST_BYTES = 9 * 1024 * 1024;

const enc = new TextEncoder();

function cors(status = 200, body: unknown = null) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    },
  });
}

const hex = (bytes: ArrayBuffer | Uint8Array) => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return [...view].map((b) => b.toString(16).padStart(2, '0')).join('');
};

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

const safeEqual = (a: unknown, b: unknown) => {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
};

async function hmacHex(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

const PBKDF2_ITERATIONS = 120000;

async function derivePasswordHash(salt: string, password: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: enc.encode(salt), iterations, hash: 'SHA-256',
  }, key, 256);
  return hex(new Uint8Array(bits));
}

async function passwordHash(salt: string, password: string): Promise<string> {
  const hash = await derivePasswordHash(salt, password, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${hash}`;
}

async function verifyPassword(cred: { salt: string; password_hash: string }, password: string): Promise<boolean> {
  const stored = String(cred.password_hash);
  if (stored.startsWith('pbkdf2$')) {
    const parts = stored.split('$');
    const iterations = Number(parts[1]);
    if (parts.length !== 3 || !Number.isInteger(iterations) || iterations < 10000 || iterations > 1000000) return false;
    const candidate = await derivePasswordHash(String(cred.salt), password, iterations);
    return safeEqual(candidate, parts[2]);
  }
  // Compatibilité avec les premiers identifiants ; la migration les remplace.
  return safeEqual(await sha256Hex(String(cred.salt) + ':' + password), stored);
}

async function issueToken(cred: { password_hash: string }): Promise<string> {
  const exp = Date.now() + SESSION_TTL_MS;
  // Le hash des identifiants fait partie de la signature : les changer révoque les sessions.
  return exp + '.' + (await hmacHex('auth:' + exp + ':' + String(cred.password_hash), SESSION_SECRET));
}

async function verifyToken(token: unknown): Promise<boolean> {
  if (!token || !SESSION_SECRET) return false;
  const raw = String(token);
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return false;
  const exp = Number(raw.slice(0, dot));
  const sig = raw.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const rows = await restGet('admin_credentials', 'select=password_hash&id=eq.main&limit=1');
  const cred = Array.isArray(rows) ? rows[0] : null;
  if (!cred) return false;
  const expected = await hmacHex('auth:' + exp + ':' + String(cred.password_hash), SESSION_SECRET);
  return safeEqual(sig, expected);
}

const baseHeaders = () => ({
  'apikey': SERVICE_KEY,
  'Authorization': 'Bearer ' + SERVICE_KEY,
  'Content-Type': 'application/json',
});

async function restGet(table: string, query: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: baseHeaders() });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${table}: ${text}`);
  return JSON.parse(text);
}

async function restPost(table: string, rows: unknown, prefer = 'return=representation', query = '') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'POST',
    headers: { ...baseHeaders(), 'Prefer': prefer },
    body: JSON.stringify(rows),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${table}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function restPatch(table: string, query: string, body: unknown) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    method: 'PATCH',
    headers: { ...baseHeaders(), 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`PATCH ${table}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function restDelete(table: string, query: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { method: 'DELETE', headers: baseHeaders() });
  if (!res.ok) throw new Error(`DELETE ${table}: ${await res.text()}`);
}

const str = (v: unknown, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

const STATUSES = ['pending', 'declared', 'confirmed', 'cancelled'];
const VALIDATION_SOURCES = ['info', 'deposit', 'whatsapp'];

function hasCompleteCustomerInfo(order: Record<string, unknown>) {
  return ['customer_name', 'customer_phone', 'customer_address', 'customer_city']
    .every((key) => str(order[key], 200).length > 0);
}

function splitForMethod(method: string, total: number) {
  const m = method.toLowerCase();
  const isMobileMoney = m.includes('wave') || m.includes('orange');
  if (!isMobileMoney) return { deposit: 0, remaining: total };
  const deposit = Math.round(total / 2);
  return { deposit, remaining: total - deposit };
}

function genRef() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return 'CMD-' + out;
}

async function sanitizeOrderItems(rawItems: unknown) {
  if (!Array.isArray(rawItems) || !rawItems.length) throw badRequest('empty_order');
  const storeRows = await restGet(STORE_TABLE, 'select=data&id=eq.main&limit=1');
  const products = Array.isArray(storeRows?.[0]?.data?.products) ? storeRows[0].data.products : [];
  const items: Array<Record<string, unknown>> = [];
  for (const raw of rawItems.slice(0, 50)) {
    const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const productId = str(it.productId, 80);
    const product = products.find((p: Record<string, unknown>) => String(p.id) === productId);
    if (!product) throw badRequest('invalid_product');
    const qty = Math.max(1, Math.min(99, Math.round(num(it.qty)) || 1));
    const allowedSizes = Array.isArray(product.sizes) ? product.sizes.map((s: unknown) => String(s)) : [];
    const size = str(it.size, 40) || allowedSizes[0] || 'Unique';
    if (allowedSizes.length && !allowedSizes.includes(size)) throw badRequest('invalid_size');
    const price = Math.round(Number(product.price));
    if (!Number.isFinite(price) || price < 0) throw badRequest('invalid_price');
    items.push({ productId, name: str(product.name, 200), size, qty, price });
  }
  if (!items.length) throw badRequest('empty_order');
  return items;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return cors(204);
  if (req.method !== 'POST') return cors(405, { ok: false, error: 'method_not_allowed' });

  let body: Record<string, unknown> = {};
  try {
    const rawBody = await req.text();
    if (rawBody.length > MAX_REQUEST_BYTES) return cors(413, { ok: false, error: 'request_too_large' });
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return cors(400, { ok: false, error: 'invalid_json' });
    body = parsed as Record<string, unknown>;
  } catch {
    return cors(400, { ok: false, error: 'invalid_json' });
  }
  const action = String(body.action || '');

  try {
    if (action === 'login') {
      const rows = await restGet('admin_credentials', 'select=username,password_hash,salt&id=eq.main');
      const cred = Array.isArray(rows) ? rows[0] : null;
      if (!cred) return cors(500, { ok: false, error: 'credentials_missing' });
      const username = String(body.username || '').slice(0, 80);
      const password = String(body.password || '').slice(0, 200);
      const okUser = safeEqual(username, String(cred.username));
      const okPass = await verifyPassword(cred, password);
      if (!okUser || !okPass) return cors(401, { ok: false, error: 'invalid_credentials' });
      return cors(200, {
        ok: true,
        token: await issueToken(cred),
        username: String(cred.username),
        isDefault: username === 'admin' && password === 'admin1234',
      });
    }

    if (action === 'save-state') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const payload = body.payload as Record<string, unknown> | null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return cors(400, { ok: false, error: 'invalid_payload' });
      if (JSON.stringify(payload).length > MAX_STATE_BYTES) return cors(413, { ok: false, error: 'payload_too_large' });
      const config = payload.config && typeof payload.config === 'object' && !Array.isArray(payload.config)
        ? { ...(payload.config as Record<string, unknown>) } : {};
      delete config.adminUsername;
      delete config.adminPassword;
      const cleanPayload = {
        version: num(payload.version) || 3,
        updatedAt: new Date().toISOString(),
        config,
        categories: Array.isArray(payload.categories) ? payload.categories : [],
        products: Array.isArray(payload.products) ? payload.products : [],
      };
      await restPost(STORE_TABLE, { id: STORE_ROW, data: cleanPayload }, 'resolution=merge-duplicates,return=minimal', '?on_conflict=id');
      return cors(200, { ok: true, updatedAt: new Date().toISOString() });
    }

    if (action === 'list-orders') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const rows = await restGet('orders', 'select=id,ref,created_at,customer_name,customer_phone,customer_address,customer_city,items,total,deposit,remaining,method,deposit_status,remaining_status,deposit_declared_at,deposit_confirmed_at,remaining_declared_at,remaining_confirmed_at,validated_at,validation_source,note&validated_at=not.is.null&order=created_at.desc&limit=300');
      return cors(200, { ok: true, orders: rows });
    }

    if (action === 'update-order') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const id = str(body.id, 60);
      if (!id) return cors(400, { ok: false, error: 'missing_id' });
      const changes: Record<string, unknown> = {};
      if (typeof body.deposit_status === 'string' && STATUSES.includes(body.deposit_status)) {
        changes.deposit_status = body.deposit_status;
        if (body.deposit_status === 'declared') changes.deposit_declared_at = new Date().toISOString();
        if (body.deposit_status === 'confirmed') changes.deposit_confirmed_at = new Date().toISOString();
        if (body.deposit_status === 'pending') { changes.deposit_declared_at = null; changes.deposit_confirmed_at = null; }
        if (body.deposit_status === 'cancelled') changes.deposit_confirmed_at = null;
      }
      if (typeof body.remaining_status === 'string' && STATUSES.includes(body.remaining_status)) {
        changes.remaining_status = body.remaining_status;
        if (body.remaining_status === 'declared') changes.remaining_declared_at = new Date().toISOString();
        if (body.remaining_status === 'confirmed') changes.remaining_confirmed_at = new Date().toISOString();
        if (body.remaining_status === 'pending') { changes.remaining_declared_at = null; changes.remaining_confirmed_at = null; }
        if (body.remaining_status === 'cancelled') changes.remaining_confirmed_at = null;
      }
      if (typeof body.note === 'string') changes.note = body.note.slice(0, 1000);
      if (!Object.keys(changes).length) return cors(400, { ok: false, error: 'no_changes' });
      const updated = await restPatch('orders', 'id=eq.' + encodeURIComponent(id) + '&validated_at=not.is.null', changes);
      if (!Array.isArray(updated) || !updated.length) return cors(404, { ok: false, error: 'order_not_found' });
      return cors(200, { ok: true });
    }

    if (action === 'delete-order') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const id = str(body.id, 60);
      if (!id) return cors(400, { ok: false, error: 'missing_id' });
      await restDelete('orders', 'id=eq.' + encodeURIComponent(id) + '&validated_at=not.is.null');
      return cors(200, { ok: true });
    }

    if (action === 'save-credentials') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const username = String(body.username || '').trim().slice(0, 80);
      const password = String(body.password || '').slice(0, 200);
      if (username.length < 3) return cors(400, { ok: false, error: 'username_too_short' });
      if (password.length < 6) return cors(400, { ok: false, error: 'password_too_short' });
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await passwordHash(salt, password);
      await restPatch('admin_credentials', 'id=eq.main', {
        username,
        password_hash: hash,
        salt,
        updated_at: new Date().toISOString(),
      });
      // Les anciens jetons sont signés avec l'ancien hash : en créer un nouveau
      // pour la session courante évite de déconnecter le vendeur.
      return cors(200, {
        ok: true,
        token: await issueToken({ password_hash: hash }),
        username,
        isDefault: username === 'admin' && password === 'admin1234',
      });
    }

    if (action === 'submit-order') {
      const o = (body.order && typeof body.order === 'object' ? body.order : {}) as Record<string, unknown>;
      // Les prix, les noms et les quantités sont validés contre le catalogue serveur.
      const items = await sanitizeOrderItems(o.items);
      const total = items.reduce((sum: number, item: Record<string, unknown>) => sum + Number(item.price) * Number(item.qty), 0);
      if (!Number.isFinite(total) || total <= 0 || total > 10000000) throw badRequest('invalid_total');
      const methodInput = str(o.method, 60);
      const method = /wave/i.test(methodInput) ? 'Wave Money'
        : /orange/i.test(methodInput) ? 'Orange Money'
        : /whatsapp/i.test(methodInput) ? 'WhatsApp'
        : 'Paiement à la livraison';
      const split = splitForMethod(method, total);
      const validationSource = str(o.validation_source, 30);
      const hasValidationSource = VALIDATION_SOURCES.includes(validationSource);
      if (validationSource && !hasValidationSource) throw badRequest('invalid_validation_source');
      if (hasValidationSource && !hasCompleteCustomerInfo(o)) throw badRequest('customer_info_required');
      if (validationSource === 'deposit' && split.deposit <= 0) throw badRequest('deposit_required');
      const validatedAt = hasValidationSource ? new Date().toISOString() : null;
      const depositStatus = validationSource === 'deposit' ? 'declared' : 'pending';
      const id = crypto.randomUUID();
      const ref = genRef();
      const customerKey = hex(crypto.getRandomValues(new Uint8Array(32)));
      await restPost('orders', {
        id,
        ref,
        customer_key: customerKey,
        created_at: new Date().toISOString(),
        customer_name: str(o.customer_name, 120),
        customer_phone: str(o.customer_phone, 40),
        customer_address: str(o.customer_address, 200),
        customer_city: str(o.customer_city, 80),
        items,
        total,
        deposit: split.deposit,
        remaining: split.remaining,
        method,
        deposit_status: depositStatus,
        deposit_declared_at: depositStatus === 'declared' ? validatedAt : null,
        remaining_status: 'pending',
        validated_at: validatedAt,
        validation_source: hasValidationSource ? validationSource : null,
      }, 'return=minimal');
      return cors(200, {
        ok: true, id, ref, customerKey, items, total,
        deposit: split.deposit, remaining: split.remaining, method,
        validatedAt, validationSource: hasValidationSource ? validationSource : null,
        depositStatus, remainingStatus: 'pending',
      });
    }

    if (action === 'declare-payment') {
      const id = str(body.id, 60);
      const customerKey = str(body.customerKey, 128);
      if (!id || !customerKey) throw badRequest('missing_order_key');
      const rows = await restGet('orders', 'select=id,customer_key,customer_name,customer_phone,customer_address,customer_city,validated_at,validation_source,deposit,deposit_status,remaining_status&id=eq.' + encodeURIComponent(id) + '&limit=1');
      const order = Array.isArray(rows) ? rows[0] : null;
      if (!order || !order.customer_key || !safeEqual(order.customer_key, customerKey)) {
        return cors(403, { ok: false, error: 'invalid_order_key' });
      }
      const part = body.part === 'remaining' ? 'remaining' : 'deposit';
      if (part === 'deposit' && ['confirmed', 'cancelled'].includes(String(order.deposit_status))) {
        return cors(409, { ok: false, error: 'payment_already_closed' });
      }
      if (part === 'remaining' && !order.validated_at) {
        return cors(409, { ok: false, error: 'order_not_validated' });
      }
      if (part === 'remaining' && String(order.deposit_status) !== 'confirmed' && Number(order.deposit) > 0) {
        return cors(409, { ok: false, error: 'deposit_not_confirmed' });
      }
      if (part === 'deposit' && !hasCompleteCustomerInfo(order)) {
        return cors(400, { ok: false, error: 'customer_info_required' });
      }
      const now = new Date().toISOString();
      const patch: Record<string, unknown> = part === 'deposit'
        ? { deposit_status: 'declared', deposit_declared_at: now }
        : { remaining_status: 'declared', remaining_declared_at: now };
      // Une déclaration d'acompte complète aussi la validation d'une ancienne
      // commande créée avant l'ajout du champ validated_at.
      if (part === 'deposit') {
        patch.validated_at = order.validated_at || now;
        patch.validation_source = order.validation_source || 'deposit';
      }
      const updated = await restPatch('orders', 'id=eq.' + encodeURIComponent(id) + '&customer_key=eq.' + encodeURIComponent(customerKey), patch);
      if (!Array.isArray(updated) || !updated.length) return cors(404, { ok: false, error: 'order_not_found' });
      return cors(200, {
        ok: true,
        validatedAt: patch.validated_at || order.validated_at || null,
        validationSource: patch.validation_source || order.validation_source || null,
        depositStatus: part === 'deposit' ? 'declared' : order.deposit_status,
        remainingStatus: part === 'remaining' ? 'declared' : order.remaining_status,
      });
    }

    if (action === 'upload-image') {
      if (!(await verifyToken(body.token))) return cors(401, { ok: false, error: 'unauthorized' });
      const path = String(body.path || '');
      const contentType = String(body.contentType || 'image/jpeg');
      const base64 = String(body.base64 || '');
      if (!/^[\w./-]+$/.test(path) || path.includes('..') || path.length > 200) return cors(400, { ok: false, error: 'invalid_path' });
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType)) return cors(400, { ok: false, error: 'invalid_content_type' });
      if (!base64 || base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return cors(413, { ok: false, error: 'invalid_size' });
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      } catch {
        return cors(400, { ok: false, error: 'invalid_base64' });
      }
      if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return cors(413, { ok: false, error: 'invalid_size' });
      const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
        method: 'POST',
        headers: {
          'apikey': SERVICE_KEY,
          'Authorization': 'Bearer ' + SERVICE_KEY,
          'Content-Type': contentType,
          'x-upsert': 'true',
        },
        body: bytes.buffer as ArrayBuffer,
      });
      if (!res.ok) return cors(500, { ok: false, error: 'storage_failed: ' + (await res.text()).slice(0, 300) });
      return cors(200, { ok: true, path });
    }

    return cors(400, { ok: false, error: 'unknown_action' });
  } catch (err) {
    const status = Number((err as { status?: number })?.status) || 500;
    if (status >= 500) console.error('store-api error:', err);
    const message = err instanceof Error ? err.message : String(err);
    return cors(status, { ok: false, error: status >= 500 ? 'server_error' : message });
  }
});
