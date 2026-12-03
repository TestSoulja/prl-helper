/**
 * Ключи и шифрование онлайн-копии.
 *
 * Только WebCrypto и стандартные объекты: ни DOM, ни сети, ни localStorage.
 * Поэтому модуль проверяется в node, а браузер получает тот же код.
 *
 * Секрет один — 20 случайных байт (S). Из него выводятся:
 *
 *   код   = Crockford base32(S), 32 символа — человеку на бумагу;
 *   id    = base64url( HMAC-SHA256(S, "opora/sync/id.v1")[0..16] ) — 22 символа;
 *   key   = HKDF-SHA256(S, salt = "opora/sync/key.v1", 32)          — 32 байта;
 *   token = base64url( HMAC-SHA256(S, "opora/sync/auth.v1") )       — 43 символа.
 *
 * Формулы вшиты константами: иначе вектор из теста перестал бы что-либо
 * доказывать. Пароля нет по решению владельца: забытый пароль дороже риска,
 * а сервер и так видит только id, token и шифртекст.
 *
 * Блоб: "OPR1" (4 байта) ‖ IV (12 байт) ‖ AES-256-GCM. AAD — строка
 * "opora/sync/blob.v1": владелец и версия формата. Чужой файл отвергается
 * по заголовку до расшифровки, испорченный — по тегу GCM.
 */

export const SYNC_ID_INFO = 'opora/sync/id.v1';
export const SYNC_KEY_SALT = 'opora/sync/key.v1';
export const SYNC_AUTH_INFO = 'opora/sync/auth.v1';
export const SYNC_AAD = 'opora/sync/blob.v1';
export const SYNC_MAGIC = 'OPR1';

export const SYNC_S_BYTES = 20;
export const SYNC_ID_BYTES = 16;
export const SYNC_KEY_BYTES = 32;
export const SYNC_TOKEN_BYTES = 32;
export const SYNC_ID_CHARS = 22;
export const SYNC_TOKEN_CHARS = 43;
export const SYNC_CODE_CHARS = 32;
export const SYNC_IV_BYTES = 12;
export const SYNC_TAG_BYTES = 16;
export const SYNC_HEADER_BYTES = 4 + SYNC_IV_BYTES;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

const subtle = () => globalThis.crypto.subtle;

function assertSecret(bytes, where) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== SYNC_S_BYTES) {
    throw new TypeError(`${where}: S должен быть ${SYNC_S_BYTES} байт`);
  }
}

function assertKey(bytes, where) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== SYNC_KEY_BYTES) {
    throw new TypeError(`${where}: ключ должен быть ${SYNC_KEY_BYTES} байт`);
  }
}

/** 16 случайных байт. Источник — только crypto.getRandomValues. */
export function newSyncSecret() {
  return globalThis.crypto.getRandomValues(new Uint8Array(SYNC_S_BYTES));
}

function toBase64url(bytes) {
  let out = '';
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64URL[(n >>> 18) & 63] + B64URL[(n >>> 12) & 63] + B64URL[(n >>> 6) & 63] + B64URL[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64URL[(n >>> 18) & 63] + B64URL[(n >>> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64URL[(n >>> 18) & 63] + B64URL[(n >>> 12) & 63] + B64URL[(n >>> 6) & 63];
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await subtle().importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await subtle().sign('HMAC', key, dataBytes));
}

/** 20 байт S → 32 символа Crockford: 160 бит делятся на 5 без остатка. */
export function encodeSyncCode(sBytes) {
  assertSecret(sBytes, 'encodeSyncCode');
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of sBytes) {
    value = ((value << 8) | byte) >>> 0;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

/** Ввод: регистр, дефисы и пробелы не значат ничего; I/L → 1, O → 0. */
export function decodeSyncCode(text) {
  if (typeof text !== 'string') throw new TypeError('decodeSyncCode: ожидалась строка');
  const stripped = text.toUpperCase().replace(/[\s-]/g, '');
  if (stripped.includes('U')) {
    throw new Error('decodeSyncCode: символ U не входит в алфавит');
  }
  const code = stripped.replace(/[IL]/g, '1').replace(/O/g, '0');
  if (code.length !== SYNC_CODE_CHARS) {
    throw new Error(`decodeSyncCode: нужно ${SYNC_CODE_CHARS} символов, пришло ${code.length}`);
  }

  const out = new Uint8Array(SYNC_S_BYTES);
  let value = 0;
  let bits = 0;
  let index = 0;
  for (const ch of code) {
    const digit = CROCKFORD.indexOf(ch);
    if (digit < 0) throw new Error(`decodeSyncCode: символ вне алфавита: ${ch}`);
    value = ((value << 5) | digit) >>> 0;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >>> bits) & 0xff;
      value &= (1 << bits) - 1;
    }
  }
  if (index !== out.length) throw new Error('decodeSyncCode: неверная длина');
  // 32 × 5 = 160 бит = 20 байт: хвостовых битов не остаётся.
  if (bits !== 0) throw new Error('decodeSyncCode: неверная длина');
  return out;
}

/** Код для глаза и для бумаги: восемь групп по четыре. */
export function groupSyncCode(code) {
  return String(code)
    .trim()
    .toUpperCase()
    .replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * id, ключ шифрования и token из одного S. Один вызов на одно действие:
 * S в память не копируется, наружу уходят только производные.
 */
export async function keysOfSyncSecret(sBytes) {
  assertSecret(sBytes, 'keysOfSyncSecret');

  const [idMac, tokenMac, keyBits] = await Promise.all([
    hmacSha256(sBytes, utf8.encode(SYNC_ID_INFO)),
    hmacSha256(sBytes, utf8.encode(SYNC_AUTH_INFO)),
    (async () => {
      const base = await subtle().importKey('raw', sBytes, 'HKDF', false, ['deriveBits']);
      return new Uint8Array(
        await subtle().deriveBits(
          {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: utf8.encode(SYNC_KEY_SALT),
            info: new Uint8Array(0),
          },
          base,
          SYNC_KEY_BYTES * 8,
        ),
      );
    })(),
  ]);

  return {
    id: toBase64url(idMac.subarray(0, SYNC_ID_BYTES)),
    key: keyBits,
    token: toBase64url(tokenMac.subarray(0, SYNC_TOKEN_BYTES)),
  };
}

async function aesKey(raw) {
  assertKey(raw, 'AES');
  return subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * Отпечаток блоба — тот же, что сервер кладёт в ETag. Считается из байтов,
 * а не из текста копии: шифртекст каждый раз новый из-за IV, поэтому
 * сравнение «до/после» возможно только по байтам.
 */
export async function sha256Hex(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('sha256Hex: ожидались байты');
  const digest = new Uint8Array(await subtle().digest('SHA-256', bytes));
  let out = '';
  for (const byte of digest) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Зашифровать текст копии. Каждое сохранение — новый IV; заголовок
 * "OPR1" стоит первым, чтобы чужой файл отвергался до расшифровки.
 */
export async function encryptCopy(text, keyBytes) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(SYNC_IV_BYTES));
  const sealed = new Uint8Array(
    await subtle().encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: utf8.encode(SYNC_AAD),
        tagLength: SYNC_TAG_BYTES * 8,
      },
      await aesKey(keyBytes),
      utf8.encode(String(text)),
    ),
  );

  const magic = utf8.encode(SYNC_MAGIC);
  const out = new Uint8Array(magic.length + iv.length + sealed.length);
  out.set(magic, 0);
  out.set(iv, magic.length);
  out.set(sealed, magic.length + iv.length);
  return out;
}

/**
 * Расшифровать блоб. Возвращает текст; на чужом заголовке, чужом ключе
 * или испорченных байтах бросает ошибку — тихого «получилось пусто» нет.
 */
export async function decryptCopy(bytes, keyBytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('decryptCopy: ожидались байты');
  if (bytes.length < SYNC_HEADER_BYTES + SYNC_TAG_BYTES) {
    throw new Error('decryptCopy: блоб короче заголовка и тега');
  }

  const magic = utf8.encode(SYNC_MAGIC);
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) throw new Error('decryptCopy: это не блоб «Опоры»');
  }

  const iv = bytes.subarray(magic.length, SYNC_HEADER_BYTES);
  const sealed = bytes.subarray(SYNC_HEADER_BYTES);
  const opened = await subtle().decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: utf8.encode(SYNC_AAD),
      tagLength: SYNC_TAG_BYTES * 8,
    },
    await aesKey(keyBytes),
    sealed,
  );
  return fromUtf8.decode(opened);
}
