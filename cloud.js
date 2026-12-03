/**
 * Сеть для онлайн-копии: ровно один адрес, два действия.
 *
 * Здесь нет ни DOM, ни данных: id и token приходят аргументами, тело —
 * готовые байты блоба. Путь всегда /v1/blob; id и token уходят только
 * заголовками, в URL их нет. Пока человек не нажал кнопку, этот модуль
 * не вызывается — приложение работает без сети.
 *
 * Сервер отвечает 404 одинаково для «копии нет» и «чужой token», поэтому
 * приложение не пытается различить эти случаи.
 */

export const SYNC_ORIGIN = 'https://kluchiki-sync.testersoulja.space';
export const SYNC_BLOB_URL = `${SYNC_ORIGIN}/v1/blob`;
export const SYNC_MAX_BYTES = 8388608;

const ID_HEADER = 'X-Kluchiki-Id';

/**
 * ETag сервера как sha256-отпечаток. Сервер может отдать сильный или
 * слабый тег, в кавычках или без — это не меняет байтов, значит и отпечатка.
 * Пустая строка значит «сервер не подтвердил сохранение», а не «ладно».
 */
export function etagHash(value) {
  const raw = String(value || '').trim();
  const strong = raw.startsWith('W/') ? raw.slice(2).trim() : raw;
  const bare = strong.replace(/^"+|"+$/g, '');
  return /^[0-9a-fA-F]{64}$/.test(bare) ? bare.toLowerCase() : '';
}

function headers(id, token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    [ID_HEADER]: id,
    ...extra,
  };
}

/** Сетевой отказ и HTTP-отказ — разные вещи: у них разные слова на экране. */
function networkError() {
  return { ok: false, kind: 'network' };
}

function httpError(status, retryAfter = '') {
  return { ok: false, kind: 'http', status, retryAfter };
}

async function call(method, id, token, extra = {}, body = null) {
  try {
    return await fetch(SYNC_BLOB_URL, {
      method,
      headers: headers(id, token, extra),
      body,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    return null;
  }
}

/**
 * PUT: сначала HEAD, чтобы не перезаписать чужое и не споткнуться о 409.
 * Копии нет — If-None-Match: *, копия есть — If-Match с её ETag.
 * Возвращает { ok, status, etag } либо { ok: false, kind }.
 */
export async function saveBlob({ id, token, body }) {
  if (!(body instanceof Uint8Array) || body.length === 0) {
    return { ok: false, kind: 'empty' };
  }
  if (body.length > SYNC_MAX_BYTES) {
    return { ok: false, kind: 'too-large', size: body.length };
  }

  const head = await call('HEAD', id, token);
  if (!head) return networkError();

  let condition;
  if (head.status === 404) {
    condition = { 'If-None-Match': '*' };
  } else if (head.ok) {
    const etag = head.headers.get('ETag');
    // Без ETag перезапись небезопасна: сервер всё равно ответит 412.
    condition = etag ? { 'If-Match': etag } : {};
  } else {
    return httpError(head.status, head.headers.get('Retry-After') || '');
  }

  const res = await call(
    'PUT',
    id,
    token,
    { 'Content-Type': 'application/octet-stream', ...condition },
    body,
  );
  if (!res) return networkError();
  if (res.status === 201 || res.status === 200) {
    return { ok: true, status: res.status, etag: res.headers.get('ETag') || '' };
  }
  return httpError(res.status, res.headers.get('Retry-After') || '');
}

/** GET: тело целиком в память. Разбирает и расшифровывает вызывающий. */
export async function loadBlob({ id, token }) {
  const res = await call('GET', id, token);
  if (!res) return networkError();
  if (res.status === 404) return { ok: false, kind: 'not-found' };
  if (!res.ok) return httpError(res.status, res.headers.get('Retry-After') || '');

  let body;
  try {
    body = new Uint8Array(await res.arrayBuffer());
  } catch {
    return networkError();
  }
  if (!body.length) return { ok: false, kind: 'empty' };
  if (body.length > SYNC_MAX_BYTES) return { ok: false, kind: 'too-large', size: body.length };

  const stamp = res.headers.get('Last-Modified');
  const modified = stamp ? Date.parse(stamp) : 0;
  return {
    ok: true,
    status: res.status,
    body,
    size: body.length,
    modified: Number.isFinite(modified) ? modified : 0,
  };
}
