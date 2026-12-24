import { createRobots } from './robots.js';
import { WebsiteError, createAgents, fetchSafely, readStart } from './net.js';
import { getWebsitePolicy } from './sessions.js';

/**
 * "Validate URL": can the server reach this address, and may it be visited automatically?
 * One request for robots.txt and one for the page; nothing is stored.
 * Resolves with { reachable, allowed, status, kind, message }.
 */
export async function checkWebsite(url) {
  const policy = getWebsitePolicy();
  const agents = createAgents();
  try {
    const robots = createRobots({ policy, agents });
    const rules = await robots.get(new URL(url).origin);
    if (rules.unreachable) return { reachable: false, allowed: null, message: `The website could not be reached: ${rules.reason}` };
    if (rules.state === 'unreadable') return { reachable: true, allowed: false, message: `The website does not allow automated access right now: ${rules.reason}.` };
    if (!rules.isAllowed(new URL(url))) return { reachable: true, allowed: false, message: 'The robots.txt file of this website does not allow automated programs to visit this address. It cannot be searched.' };
    const res = await fetchSafely(url, { policy, agents, headers: { Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5' } });
    const first = res.status >= 200 && res.status < 300 ? await readStart(res.body, 1024) : (res.raw.resume(), null);
    if (!first) {
      const meaning = { 401: 'a login is required', 403: 'access is not allowed', 404: 'the page was not found' }[res.status];
      return { reachable: false, allowed: true, status: res.status, message: `The page answered with status ${res.status}${meaning ? `: ${meaning}` : ''}.` };
    }
    const kind = first.includes('%PDF-') ? 'pdf' : /html|xml/i.test(String(res.headers['content-type'] ?? '')) ? 'page' : 'other';
    return {
      reachable: true, allowed: true, status: res.status, kind, finalUrl: res.url, crawlDelay: rules.delay,
      message: kind === 'pdf' ? 'This address is a PDF itself; it can be downloaded.' : kind === 'page' ? 'The website can be reached and allows automated access.' : 'The address can be reached, but it is neither a web page nor a PDF.',
    };
  } catch (err) {
    if (err instanceof WebsiteError) return { reachable: false, allowed: null, message: err.message };
    throw err;
  } finally {
    agents.destroy();
  }
}
