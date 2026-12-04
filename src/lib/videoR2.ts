/**
 * Private Cloudflare R2 Storage & AWS SigV4 Presigner for ChatLustora Video Platform
 * Strictly isolated to the `chatlustora-videos` bucket / `VIDEO_MEDIA` binding.
 * Never falls back to `CHAT_MEDIA`. Fails closed if required `VIDEO_R2_*` credentials are missing.
 */

export interface VideoR2Binding {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: {
      httpMetadata?: { contentType?: string; contentDisposition?: string; cacheControl?: string };
      customMetadata?: Record<string, string>;
    }
  ): Promise<unknown>;
  get(
    key: string,
    options?: { range?: { offset?: number; length?: number; suffix?: number } }
  ): Promise<{
    body: ReadableStream<Uint8Array> | null;
    size?: number;
    etag?: string;
    httpEtag?: string;
    httpMetadata?: { contentType?: string; contentDisposition?: string; cacheControl?: string };
    customMetadata?: Record<string, string>;
  } | null>;
  delete(keys: string | string[]): Promise<void | boolean>;
}

export interface VideoR2EnvConfig {
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpointUrl: string;
}

export type VideoR2ConfigResult =
  | { configured: true; config: VideoR2EnvConfig }
  | { configured: false; missingKeys: string[]; error: string };

const R2_ACCOUNT_ID_REGEX = /^[a-f0-9]{16,64}$/i;
const R2_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export function resolveVideoR2Config(env?: Record<string, any> | null): VideoR2ConfigResult {
  const accountId = typeof env?.VIDEO_R2_ACCOUNT_ID === 'string' ? env.VIDEO_R2_ACCOUNT_ID.trim() : '';
  const bucketName = typeof env?.VIDEO_R2_BUCKET_NAME === 'string' ? env.VIDEO_R2_BUCKET_NAME.trim() : '';
  const accessKeyId = typeof env?.VIDEO_R2_ACCESS_KEY_ID === 'string' ? env.VIDEO_R2_ACCESS_KEY_ID.trim() : '';
  const secretAccessKey =
    typeof env?.VIDEO_R2_SECRET_ACCESS_KEY === 'string' ? env.VIDEO_R2_SECRET_ACCESS_KEY.trim() : '';

  const missingKeys: string[] = [];
  if (!accountId) missingKeys.push('VIDEO_R2_ACCOUNT_ID');
  if (!bucketName) missingKeys.push('VIDEO_R2_BUCKET_NAME');
  if (!accessKeyId) missingKeys.push('VIDEO_R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missingKeys.push('VIDEO_R2_SECRET_ACCESS_KEY');

  if (missingKeys.length > 0) {
    return {
      configured: false,
      missingKeys,
      error: `Private video storage unavailable: missing required configuration (${missingKeys.join(', ')}).`,
    };
  }

  if (!R2_ACCOUNT_ID_REGEX.test(accountId) || !R2_BUCKET_NAME_REGEX.test(bucketName)) {
    return {
      configured: false,
      missingKeys: [],
      error: 'Private video storage misconfigured: invalid R2 account ID or bucket name.',
    };
  }

  return {
    configured: true,
    config: {
      accountId,
      bucketName,
      accessKeyId,
      secretAccessKey,
      endpointUrl: `https://${accountId}.r2.cloudflarestorage.com`,
    },
  };
}

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(digest);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array | string, message: string): Promise<Uint8Array> {
  const rawKey =
    typeof key === 'string'
      ? new TextEncoder().encode(key)
      : key instanceof Uint8Array
      ? key
      : new Uint8Array(key);
  const keyCopy = new Uint8Array(rawKey.byteLength);
  keyCopy.set(rawKey);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeObjectKeyPath(objectKey: string): string {
  return objectKey
    .split('/')
    .filter(Boolean)
    .map(encodeRfc3986)
    .join('/');
}

function formatAmzTimestamps(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, '');
  const timeStamp = iso.slice(11, 19).replace(/:/g, '');
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

/**
 * Generates an AWS Signature Version 4 pre-signed URL for private Cloudflare R2 S3 access.
 */
export async function createPresignedR2Url(params: {
  config: VideoR2EnvConfig;
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  objectKey: string;
  expiresInSeconds?: number;
  responseContentType?: string;
  now?: Date;
}): Promise<{ url: string; expiresAt: string }> {
  const { config, method, objectKey, responseContentType } = params;
  const now = params.now || new Date();
  const clampedExpires = Math.max(60, Math.min(900, Math.floor(params.expiresInSeconds ?? 300)));
  const { amzDate, dateStamp } = formatAmzTimestamps(now);
  const region = 'auto';
  const service = 's3';
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const cleanKey = objectKey.replace(/^\/+/, '');
  const canonicalUri = `/${encodeRfc3986(config.bucketName)}/${encodeObjectKeyPath(cleanKey)}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const queryMap: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(clampedExpires),
    'X-Amz-SignedHeaders': 'host',
  };

  if (method === 'GET' && responseContentType) {
    queryMap['response-content-type'] = responseContentType;
  }

  const canonicalQuery = Object.keys(queryMap)
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryMap[k])}`)
    .join('&');

  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const url = `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  const expiresAt = new Date(now.getTime() + clampedExpires * 1000).toISOString();
  return { url, expiresAt };
}

export async function putVideoObjectToR2(params: {
  r2Binding?: VideoR2Binding | null;
  config: VideoR2EnvConfig;
  objectKey: string;
  bytes: Uint8Array;
  contentType: string;
  customMetadata?: Record<string, string>;
}): Promise<{ ok: boolean; error?: string }> {
  const { r2Binding, config, objectKey, bytes, contentType, customMetadata } = params;

  if (r2Binding) {
    try {
      await r2Binding.put(objectKey, bytes, {
        httpMetadata: {
          contentType,
          contentDisposition: 'inline',
          cacheControl: 'private, max-age=300',
        },
        customMetadata,
      });
      return { ok: true };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Failed to write video object to Cloudflare R2 binding.',
      };
    }
  }

  // Fallback to real AWS SigV4 signed PUT against Cloudflare R2 S3 endpoint
  try {
    const { url } = await createPresignedR2Url({
      config,
      method: 'PUT',
      objectKey,
      expiresInSeconds: 180,
    });
    const bodyCopy = new Uint8Array(bytes.byteLength);
    bodyCopy.set(bytes);
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
      },
      body: bodyCopy.buffer,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        error: `Cloudflare R2 S3 upload rejected (HTTP ${res.status})${text ? `: ${text.slice(0, 120)}` : ''}.`,
      };
    }
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Network failure uploading video to Cloudflare R2.',
    };
  }
}

export async function deleteVideoObjectFromR2(params: {
  r2Binding?: VideoR2Binding | null;
  config?: VideoR2EnvConfig | null;
  objectKey: string;
}): Promise<boolean> {
  const { r2Binding, config, objectKey } = params;
  if (!objectKey) return false;
  if (r2Binding) {
    try {
      await r2Binding.delete(objectKey);
      return true;
    } catch {
      return false;
    }
  }
  if (!config) return false;
  try {
    const { url } = await createPresignedR2Url({
      config,
      method: 'DELETE',
      objectKey,
      expiresInSeconds: 120,
    });
    const res = await fetch(url, { method: 'DELETE' });
    return res.ok || res.status === 204 || res.status === 404;
  } catch {
    return false;
  }
}

export function isValidVideoObjectKey(rawKey?: string | null): boolean {
  if (!rawKey || typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  if (trimmed.length < 8 || trimmed.length > 256) return false;
  if (trimmed.includes('..') || trimmed.startsWith('/') || trimmed.includes('\\')) return false;
  return /^videos\/[a-zA-Z0-9_./-]+$/.test(trimmed);
}
