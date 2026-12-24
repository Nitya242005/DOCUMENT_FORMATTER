import net from 'node:net';

/**
 * Validate a website URL supplied by the user (its form). The website workflow (Phase 8)
 * also checks every resolved address and redirect when it connects: see server/website/net.js.
 * `localCheck: false` leaves the check of local and private addresses to that policy.
 */

const PRIVATE_V4 = [
  ['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.168.0.0', 16], ['100.64.0.0', 10], ['0.0.0.0', 8],
];

const ipv4ToInt = (ip) => ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;

function isPrivateIPv4(ip) {
  const value = ipv4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  return mapped ? isPrivateIPv4(mapped[1]) : false;
}

export function validateWebsiteUrl(input, { localCheck = true } = {}) {
  const fail = (message) => ({ valid: false, message });
  if (typeof input !== 'string' || !input.trim()) return fail('Please enter a website URL.');
  let raw = input.trim();
  if (raw.length > 2048) return fail('The URL is too long (maximum 2048 characters).');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return fail('This does not look like a valid web address. Example: https://www.example.org/manuscripts');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return fail('Only http:// and https:// website addresses are supported.');
  }
  if (url.username || url.password) return fail('URLs containing a username or password are not allowed.');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return fail('The URL must include a website name.');
  if (localCheck && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    return fail('Local or internal network addresses are not allowed.');
  }
  const ipVersion = net.isIP(host);
  if (localCheck && ((ipVersion === 4 && isPrivateIPv4(host)) || (ipVersion === 6 && isPrivateIPv6(host)))) {
    return fail('Private or local network IP addresses are not allowed.');
  }
  if (ipVersion === 0 && (!host.includes('.') || /\.$/.test(host) || !/^[a-z0-9.-]+$/i.test(host) || /\.\d+$/.test(host))) {
    return fail('Please enter a complete website address, e.g. www.example.org.');
  }

  url.hash = '';
  return { valid: true, normalizedUrl: url.toString(), hostname: url.hostname, protocol: url.protocol.replace(':', '') };
}
