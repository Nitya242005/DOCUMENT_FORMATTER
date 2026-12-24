import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { config } from '../config.js';

/**
 * Every request of the website workflow goes through here. Because users can enter any
 * address, the server must never be used to reach its own network (SSRF):
 *   - only http and https, no user names or passwords in the URL, only usual ports;
 *   - names such as localhost and *.internal are refused;
 *   - every address a name resolves to is checked at the moment of connecting, so a name
 *     that later points elsewhere (DNS rebinding) cannot reach a private address;
 *   - redirects are followed one by one, and every destination is checked again.
 */

export class WebsiteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebsiteError';
    this.code = code;
  }
}

const blocked = new net.BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(base, bits, 'ipv4');
for (const [base, bits] of [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(base, bits, 'ipv6');

/** IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible, and NAT64 (64:ff9b::/96). */
function embeddedIPv4(ip) {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return null;
  const [a, b] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

/** Is this an address on the public internet (not private, local, reserved or the cloud metadata service)? */
export function isPublicAddress(ip) {
  const version = net.isIP(ip);
  if (version === 4) return !blocked.check(ip, 'ipv4');
  if (version !== 6) return false;
  const inner = embeddedIPv4(ip);
  if (inner) return isPublicAddress(inner) && !/^::\d/.test(ip); // IPv4-compatible addresses are deprecated
  return !blocked.check(ip, 'ipv6');
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|localdomain)$/i;

/**
 * Does this host name an internal network: a private, local or reserved IP address, a local
 * name, or a name without a dot? Fixed rules, the same in tests: nothing is looked up.
 */
export function isInternalHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return !isPublicAddress(host);
  return BLOCKED_NAMES.test(host) || !host.includes('.');
}

/**
 * Which addresses may be contacted. Tests replace it to reach their own local web servers;
 * nothing a user sends can change it.
 */
export const defaultPolicy = Object.freeze({
  allowAddress: (ip, port) => isPublicAddress(ip) && config.website.ports.includes(port),
  allowName: (host) => !BLOCKED_NAMES.test(host) && host.includes('.'),
  lookup: (host, callback) => dns.lookup(host, { all: true, verbatim: true }, callback),
});

const portOf = (url) => Number(url.port) || (url.protocol === 'https:' ? 443 : 80);

/** Refuse a URL before anything is sent. Throws WebsiteError, else returns the URL object. */
export function checkUrl(input, policy = defaultPolicy) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    throw new WebsiteError('INVALID_URL', 'This is not a valid web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebsiteError('BLOCKED_URL', 'Only http:// and https:// addresses can be used.');
  if (url.username || url.password) throw new WebsiteError('BLOCKED_URL', 'Addresses with a user name or password are not used.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = portOf(url);
  if (net.isIP(host)) {
    if (!policy.allowAddress(host, port)) throw new WebsiteError('BLOCKED_URL', 'Private, local or reserved network addresses are not allowed.');
  } else {
    if (!policy.allowName(host)) throw new WebsiteError('BLOCKED_URL', 'Local or internal network names are not allowed.');
    if (!policy.allowAddress('8.8.8.8', port)) throw new WebsiteError('BLOCKED_URL', `Port ${port} is not allowed.`);
  }
  return url;
}

/** DNS lookup that only returns addresses the policy allows: used by the socket itself. */
function guardedLookup(policy, port) {
  return (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options;
    policy.lookup(hostname, (err, addresses) => {
      if (err) return done(new WebsiteError('DNS_FAILED', `The website name "${hostname}" could not be found.`));
      const list = (Array.isArray(addresses) ? addresses : [addresses]).filter((a) => a?.address);
      if (!list.length) return done(new WebsiteError('DNS_FAILED', `The website name "${hostname}" could not be found.`));
      if (list.some((a) => !policy.allowAddress(a.address, port))) {
        return done(new WebsiteError('BLOCKED_URL', `"${hostname}" points to a private or local network address, which is not allowed.`));
      }
      if (opts.all) return done(null, list.map((a) => ({ address: a.address, family: a.family ?? net.isIP(a.address) })));
      return done(null, list[0].address, list[0].family ?? net.isIP(list[0].address));
    });
  };
}

/** A set of connections for one search: kept open between requests to the same website, as browsers do. */
export function createAgents() {
  const options = { keepAlive: true, maxSockets: 6, maxFreeSockets: 4, timeout: 60_000 };
  return { http: new http.Agent(options), https: new https.Agent(options), destroy() { this.http.destroy(); this.https.destroy(); } };
}

/**
 * One request, without following redirects. Resolves with the response (headers read, body not)
 * once it has started. The body stream is decoded if the server compressed it.
 */
function requestOnce(url, { method = 'GET', headers = {}, policy, agents, signal, timeoutMs, idleTimeoutMs, decode }) {
  return new Promise((resolve, reject) => {
    const port = portOf(url);
    const lib = url.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const req = lib.request(url, {
      method,
      agent: agents?.[url.protocol === 'https:' ? 'https' : 'http'],
      lookup: guardedLookup(policy, port),
      headers: { 'User-Agent': config.website.userAgent, ...headers },
      signal,
      maxHeaderSize: 64 * 1024,
    });
    const timer = setTimeout(() => {
      fail(new WebsiteError('TIMEOUT', 'The website did not answer in time.'));
      req.destroy();
    }, timeoutMs);
    req.setTimeout(idleTimeoutMs, () => req.destroy(new WebsiteError('TIMEOUT', 'The connection stalled: no data arrived for too long.')));
    req.on('error', (err) => {
      if (err instanceof WebsiteError) return fail(err);
      if (err.name === 'AbortError') return fail(new WebsiteError('CANCELLED', 'Cancelled.'));
      const known = {
        ECONNREFUSED: 'The website refused the connection.',
        ECONNRESET: 'The connection was closed by the website.',
        ENOTFOUND: 'The website name could not be found.',
        EAI_AGAIN: 'The website name could not be found.',
        CERT_HAS_EXPIRED: 'The website has an expired security certificate.',
        DEPTH_ZERO_SELF_SIGNED_CERT: 'The website has an untrusted security certificate.',
        UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The website has an untrusted security certificate.',
        ERR_TLS_CERT_ALTNAME_INVALID: 'The security certificate does not belong to this website.',
      };
      fail(new WebsiteError('NETWORK', known[err.code] ?? `The website could not be reached (${err.code ?? err.message}).`));
    });
    req.on('response', (res) => {
      if (settled) return res.destroy();
      settled = true;
      clearTimeout(timer);
      // A body that is never read (a redirect, a refused answer) or a connection that drops after
      // reading stopped must not end the program: an 'error' with no listener would. Code that reads
      // the body still gets the error, through for await or pipeline.
      res.on('error', () => {});
      let body = res;
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (decode && ['gzip', 'x-gzip', 'deflate', 'br'].includes(encoding)) {
        const decoder = encoding === 'br' ? zlib.createBrotliDecompress() : encoding === 'deflate' ? zlib.createInflate() : zlib.createGunzip();
        decoder.on('error', () => {});
        res.on('error', (err) => decoder.destroy(err));
        decoder.on('close', () => res.destroy()); // stop downloading once the reader is done
        body = res.pipe(decoder);
      }
      resolve({ status: res.statusCode, headers: res.headers, body, raw: res, encoded: Boolean(decode && encoding && encoding !== 'identity') });
    });
    req.end();
  });
}

/**
 * GET or HEAD a URL and follow redirects safely. Every destination is checked by the policy
 * and by `allowRedirect(url)`; a loop or more than maxRedirects redirects is refused.
 * Resolves with { url (final), status, headers, body, raw, redirects }.
 */
export async function fetchSafely(input, {
  method = 'GET', headers = {}, policy = defaultPolicy, agents, signal, allowRedirect = () => true, compressed = true,
  timeoutMs = config.website.timeoutMs, idleTimeoutMs = config.website.idleTimeoutMs, maxRedirects = config.website.maxRedirects,
} = {}) {
  let url = checkUrl(input, policy);
  const seen = new Set([url.href]);
  const redirects = [];
  let sendHeaders = headers;
  for (;;) {
    // Files are asked for as they are; if a server compresses them anyway, they are unpacked to the same bytes.
    const res = await requestOnce(url, { method, headers: { 'Accept-Encoding': compressed ? 'gzip, deflate, br' : 'identity', ...sendHeaders }, policy, agents, signal, timeoutMs, idleTimeoutMs, decode: method !== 'HEAD' });
    const location = res.headers.location;
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return { ...res, url: url.href, redirects };
    res.body.resume(); // the body of a redirect is not needed
    if (res.body !== res.raw) res.raw.resume();
    if (redirects.length >= maxRedirects) throw new WebsiteError('TOO_MANY_REDIRECTS', 'The address redirects too many times.');
    let next;
    try {
      next = new URL(location, url);
    } catch {
      throw new WebsiteError('BAD_REDIRECT', 'The website redirects to an invalid address.');
    }
    next.hash = '';
    if (seen.has(next.href)) throw new WebsiteError('REDIRECT_LOOP', 'The address redirects in a loop.');
    seen.add(next.href);
    checkUrl(next, policy);
    if (!allowRedirect(next)) throw new WebsiteError('BLOCKED_REDIRECT', `The address redirects to ${next.host}, which is not followed.`);
    redirects.push(next.href);
    // Cookies and the like belong to one website: they never follow a redirect to another.
    if (next.origin !== url.origin) sendHeaders = Object.fromEntries(Object.entries(sendHeaders).filter(([key]) => !/^(cookie|authorization|referer|origin)$/i.test(key)));
    url = next;
  }
}

/** Read a whole (small) body, up to `limit` bytes. */
export async function readBody(body, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) {
      body.destroy();
      throw new WebsiteError('TOO_LARGE', 'The page is too large to be read.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Read up to `count` bytes from the start of a body, then stop the transfer. */
export async function readStart(body, count) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= count) break;
    }
  } catch {
    // What arrived is enough to decide.
  }
  body.destroy();
  return Buffer.concat(chunks).subarray(0, count);
}

/** How long a website asks to wait (Retry-After in seconds or as a date); 2 seconds if it does not say. */
export function retryAfter(headers) {
  const value = headers['retry-after'];
  if (value === undefined) return 2000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 2000;
}

/**
 * Pauses between requests to the same website. `wait(host)` resolves when the next request may
 * start; each website keeps its own pace (robots.txt may ask for a longer pause).
 */
export function createPacer(defaultDelay = config.website.delayMs) {
  const next = new Map();
  const delays = new Map();
  return {
    setDelay(host, ms) {
      delays.set(host, Math.min(config.website.maxDelayMs, Math.max(defaultDelay, ms)));
    },
    delayOf: (host) => delays.get(host) ?? defaultDelay,
    /** One pause before the next request, when a website asks for it (429 or 503 with Retry-After). */
    pause(host, ms) {
      next.set(host, Math.max(next.get(host) ?? 0, Date.now() + Math.min(config.website.maxDelayMs, ms)));
    },
    async wait(host, signal) {
      const delay = delays.get(host) ?? defaultDelay;
      const now = Date.now();
      const at = Math.max(now, next.get(host) ?? 0);
      next.set(host, at + delay);
      if (at > now) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, at - now);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new WebsiteError('CANCELLED', 'Cancelled.'));
          }, { once: true });
        });
      }
    },
  };
}
