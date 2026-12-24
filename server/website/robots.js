import { config } from '../config.js';
import { WebsiteError, fetchSafely, readBody } from './net.js';

/**
 * robots.txt (RFC 9309): which parts of a website automated programs may visit.
 * The rules of the group for this program apply, else those for every program (*).
 * The longest matching rule decides; on a tie Allow wins. "*" and "$" are understood.
 */

function decodePath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function toPattern(path) {
  const anchored = path.endsWith('$');
  const body = (anchored ? path.slice(0, -1) : path).split('*').map((part) => decodePath(part).replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** Read a robots.txt file: { groups: [{ agents, rules, delay }], sitemaps }. */
export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    const clean = line.replace(/#.*/, '').trim();
    const colon = clean.indexOf(':');
    if (colon < 1) continue;
    const key = clean.slice(0, colon).trim().toLowerCase();
    const value = clean.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [], delay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') {
      if (value) current.rules.push({ allow: key === 'allow', length: value.length, pattern: toPattern(value) });
      else if (key === 'disallow') current.rules.push({ allow: true, length: 0, pattern: /^/ }); // "Disallow:" with nothing allows everything
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.delay = seconds * 1000;
    }
  }
  return { groups, sitemaps };
}

/** The rules that apply to this program: { isAllowed(url), delay, sitemaps }. */
export function rulesFor(parsed, name = config.website.robotsName) {
  const own = name.toLowerCase();
  const specific = parsed.groups.filter((g) => g.agents.some((a) => a !== '*' && own.includes(a)));
  const chosen = specific.length ? specific : parsed.groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);
  const delays = chosen.map((g) => g.delay).filter((d) => d !== null);
  return {
    delay: delays.length ? Math.max(...delays) : null,
    sitemaps: parsed.sitemaps,
    isAllowed(input) {
      const url = input instanceof URL ? input : new URL(input);
      if (url.pathname === '/robots.txt') return true;
      const path = decodePath(url.pathname + url.search);
      let best = null;
      for (const rule of rules) {
        if (!rule.pattern.test(path)) continue;
        if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) best = rule;
      }
      return best ? best.allow : true;
    },
  };
}

const EVERYTHING = { delay: null, sitemaps: [], isAllowed: () => true, state: 'none' };
const NOTHING = { delay: null, sitemaps: [], isAllowed: () => false, state: 'unreadable' };

/**
 * Fetch and read the robots.txt of a website (origin), once per search.
 * Missing (4xx): everything is allowed. Not readable (5xx, network): nothing is visited, as the
 * standard asks, and the reason is reported.
 */
export function createRobots({ policy, agents }) {
  const cache = new Map();
  const load = async (origin) => {
    try {
      const res = await fetchSafely(`${origin}/robots.txt`, { policy, agents, allowRedirect: () => true });
      if (res.status >= 200 && res.status < 300) {
        const text = (await readBody(res.body, 512_000).catch(() => Buffer.alloc(0))).toString('utf8');
        return { ...rulesFor(parseRobots(text)), state: 'read' };
      }
      res.raw.resume();
      if (res.status >= 400 && res.status < 500) return EVERYTHING;
      return { ...NOTHING, reason: `its robots.txt answered with an error (${res.status})` };
    } catch (err) {
      if (err.code === 'CANCELLED' || err.code === 'BLOCKED_URL') throw err;
      if (err instanceof WebsiteError && /DNS|NETWORK|TIMEOUT/.test(err.code)) return { ...NOTHING, reason: err.message, unreachable: true };
      return { ...NOTHING, reason: 'its robots.txt could not be read' };
    }
  };
  return {
    get(origin) {
      if (!cache.has(origin)) cache.set(origin, load(origin));
      return cache.get(origin);
    },
  };
}
