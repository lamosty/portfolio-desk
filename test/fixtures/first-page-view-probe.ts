// Renders the first page from the real composer on the fictional demo data: once at read time and
// once ten days later, when every saved close is old. Prints the payload parts the view test reads.
import { setSystemTime } from 'bun:test';
import { join } from 'node:path';
import { generateDemoData } from '../../scripts/demo-data';
const now = new Date('2026-10-22T17:00:00Z');
setSystemTime(now);
const directory = generateDemoData(process.argv[2]!, now);
process.env.DESK_DATA_DIR = directory;
process.env.OML_DIR = join(directory, 'sources');
process.env.DESK_ENV_FILE = join(directory, 'absent.env');
const { loadFirstPageInputs, composeFirstPage } = await import('../../src/web/first-page');
const tools = await import('../../src/tools');
// @ts-expect-error No-build browser renderer; renderFirstPage is pure and server-safe.
const { renderFirstPage } = await import('../../web/js/first.js');
const inputs = await loadFirstPageInputs(tools, now);
// The demo account holds no giant; one added share position lets the composer join a weight.
const share = inputs.account?.holdings.find(h => !('option' in h));
const held = share ? { ...inputs, account: { ...inputs.account!, holdings: [...inputs.account!.holdings, { ...share, symbol: 'NVDA', name: 'Nvidia', currency: 'USD', weightPct: 4.5 }] } } : inputs;
const page = composeFirstPage(held, now), later = composeFirstPage(held, new Date(now.getTime() + 10 * 864e5));
// The account read 9 minutes before the page, in the US session: its 10 minutes run out 1 minute
// after the read, long before the page's own 10-minute step.
const nineAgo = new Date(now.getTime() - 9 * 60_000).toISOString();
const nearInputs = { ...held, account: { ...held.account!, asOf: nineAgo }, orderEvidence: { ...held.orderEvidence!, asOf: nineAgo } };
const near = composeFirstPage(nearInputs, now);
console.log(JSON.stringify({ giants: page.giants, ages: page.ages, today: page.returns?.windows?.find((w: { key: string }) => w.key === 'today'),
  html: String(renderFirstPage(page)), laterHtml: String(renderFirstPage(later)), laterGiants: later.giants,
  near: { account: near.account?.freshness, orders: near.orders.map(o => ({ state: o.status?.state, stateUntil: o.stateUntil })),
    atRead: String(renderFirstPage(near, { now: now.getTime() })), twoLater: String(renderFirstPage(near, { now: now.getTime() + 2 * 60_000 })) } }));
