// The screens of the signed-in app, by address. `parseRoute` turns a pathname into one of them; whatever it does not
// know is `home`, which the shell replaces with the first team.

export type Route =
  | { name: 'home' }
  | { name: 'team'; key: string }
  | { name: 'teamView'; key: string; viewId: string }
  | { name: 'issue'; identifier: string }
  | { name: 'myIssues' }
  | { name: 'inbox' }
  | { name: 'compose' }
  | { name: 'sent' }
  | { name: 'teamLoad' }
  | { name: 'report' }
  | { name: 'handoff'; id: string }
  | { name: 'settings' }
  | { name: 'cycles'; key: string }
  | { name: 'cycle'; key: string; number: number }
  | { name: 'triage'; key: string }
  | { name: 'projects' }
  | { name: 'project'; id: string }
  | { name: 'roadmap' }
  | { name: 'initiatives' }
  | { name: 'initiative'; id: string };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A team key, a dash and the number: the key itself may hold dashes. */
const IDENTIFIER = /^(.+)-\d+$/;

/** The number in `/cycles/3`: a positive whole number, written as digits only. */
function cycleNumber(part: string): number | null {
  if (!/^\d+$/.test(part)) return null;
  const number = Number(part);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

export function parseRoute(pathname: string): Route {
  const parts = pathname.split('/').filter(Boolean);
  const [first, second, third, fourth] = parts;
  if (parts.length === 0) return { name: 'home' };
  if (first === 'settings') return { name: 'settings' };
  if (first === 'my-issues' && parts.length === 1) return { name: 'myIssues' };
  if (first === 'inbox') {
    // The composer, or one handoff of the Inbox; anything else under `/inbox` is the Inbox itself.
    if (parts.length === 2 && second === 'new') return { name: 'compose' };
    if (parts.length === 2 && second === 'sent') return { name: 'sent' };
    if (parts.length === 3 && second === 'handoffs' && third !== undefined && GUID.test(third)) {
      return { name: 'handoff', id: third.toLowerCase() };
    }
    return { name: 'inbox' };
  }
  if (first === 'roadmap' && parts.length === 1) return { name: 'roadmap' };
  if (first === 'team-load' && parts.length === 1) return { name: 'teamLoad' };
  if (first === 'report' && parts.length === 1) return { name: 'report' };
  if (first === 'projects' || first === 'initiatives') {
    const list = first === 'projects' ? 'projects' : 'initiatives';
    if (parts.length === 1) return { name: list };
    if (parts.length === 2 && second !== undefined && GUID.test(second)) {
      return first === 'projects'
        ? { name: 'project', id: second.toLowerCase() }
        : { name: 'initiative', id: second.toLowerCase() };
    }
    return { name: 'home' };
  }
  if (first === 'teams' && second !== undefined) {
    const key = decode(second);
    if (key === null) return { name: 'home' };
    if (parts.length === 2) return { name: 'team', key };
    if (third === 'cycles' && parts.length === 3) return { name: 'cycles', key };
    if (third === 'cycles' && parts.length === 4 && fourth !== undefined) {
      const number = cycleNumber(fourth);
      return number === null ? { name: 'home' } : { name: 'cycle', key, number };
    }
    if (third === 'triage' && parts.length === 3) return { name: 'triage', key };
    if (parts.length === 4 && third === 'views' && fourth !== undefined && GUID.test(fourth)) {
      return { name: 'teamView', key, viewId: fourth.toLowerCase() };
    }
    return { name: 'home' };
  }
  if (first === 'issues' && second !== undefined && parts.length === 2) {
    const identifier = decode(second);
    if (identifier !== null && IDENTIFIER.test(identifier)) return { name: 'issue', identifier };
  }
  return { name: 'home' };
}

/** The key of the team a screen is about (`/issues/ENG-12` is about `ENG`), or null for the screens of no one team. */
export function routeTeamKey(route: Route): string | null {
  switch (route.name) {
    case 'team':
    case 'teamView':
    case 'cycles':
    case 'cycle':
    case 'triage':
      return route.key;
    case 'issue':
      return IDENTIFIER.exec(route.identifier)?.[1] ?? null;
    default:
      return null;
  }
}

/** `ENG-12` as its team key and number; the key itself may hold dashes. Null for anything else. */
export function splitIdentifier(identifier: string): { key: string; number: number } | null {
  const match = /^(.+)-(\d+)$/.exec(identifier);
  if (!match) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) && number > 0 ? { key: match[1] as string, number } : null;
}
