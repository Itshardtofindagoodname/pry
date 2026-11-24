import { h, icon, ago, plural, modal, toast, copy } from '../ui.js';
import { S, api, href } from '../api.js';
import { brand } from '../brand.js';
import { threadRow } from './threads.js';
import { visBadge } from './home.js';
import { seo } from '../seo.js';
import { openAppearance } from '../appearance.js';

const NS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids.flat().filter(Boolean));
  return el;
}
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const DOW = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const num = n => n.toLocaleString();

/** The page at #/u/<name>. */
export async function profilePage(view, name) {
  brand({ css: S.org.customCss });
  view.replaceChildren(await profileDashboard(name, {}));
}

/** A person's page: who they are beside a dial of their year. Also drawn at the top of the home page. */
export async function profileDashboard(name, { home }) {
  const q = encodeURIComponent(name);
  const [u, act, work] = await Promise.all([
    api('/users/' + q),
    api(`/users/${q}/activity?tz=${new Date().getTimezoneOffset()}`),
    home ? api('/work').catch(() => null) : null,
  ]);
  if (!home) { const p = u.profile; seo({ title: `@${u.name} · pry`, description: p.bio || [act.total ? `${act.total} moments saved` : '', (p.stack || []).slice(0, 5).join(', ')].filter(Boolean).join('. ') || `${p.display || u.name} on pry`, path: S.free ? '/u/' + u.name : null, index: S.free && !S.user, image: S.free ? `/u/${encodeURIComponent(u.name)}/card.png` : null }); }
  const stage = h('section', { class: 'pf-stage' }, who(u, act), dialPanel(u, act));
  stage.style.setProperty('--glow', (act.year ? Math.min(28, 9 + act.year / 22) : 11).toFixed(1) + '%'); // the more you work, the brighter the dawn behind the dial
  return h('div', { class: 'pf' },
    stage,
    ledger(act),
    work && (work.mine.length || work.review.length) ? openWork(work) : null,
    act.total ? h('div', { class: 'pf-two' }, repoBars(act), rhythm(act)) : null,
    act.total ? h('div', { class: 'pf-two' }, recent(act), languages(act)) : null);
}

// ---------- who they are ----------
// Plain text on the page: no avatar badge, no boxes, no pills. Long names, links and values simply wrap.
function who(u, act) {
  const p = u.profile, shown = p.display || u.name;
  const empty = !p.bio && !p.location && !p.website && !p.stack.length && !p.setup.length;
  const since = act.first ? new Date(act.first * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'long' }) : '';
  const site = p.website && (/^https?:\/\//.test(p.website)
    ? h('a', { href: p.website, target: '_blank', rel: 'noopener noreferrer' }, p.website.replace(/^https?:\/\//, '').replace(/\/$/, ''))
    : h('span', {}, p.website));
  const about = [p.location && h('span', {}, 'Based in ', h('b', {}, p.location), '. '), site && h('span', {}, site, '. '), since && h('span', {}, 'Saving moments since ', since, '.')].filter(Boolean);
  return h('div', { class: 'pf-who' },
    h('h1', { class: 'pf-name' }, shown),
    h('div', { class: 'pf-handle' }, '@' + u.name, u.role === 'owner' && S.mode === 'org' ? ', owner' : ''),
    about.length ? h('p', { class: 'pf-about' }, about) : null,
    p.bio ? h('p', { class: 'pf-bio' }, p.bio) : null,
    empty && u.canEdit ? h('p', { class: 'pf-bio dim' }, 'Add a line about yourself, where you’re from, and what you build. It’s the first thing people see here.') : null,
    p.stack.length ? h('div', { class: 'pf-row' }, h('span', { class: 'k' }, 'Stack'), h('p', { class: 'hls' }, p.stack.flatMap(t => [h('span', { class: 'hl', title: t }, t), ' ']))) : null,
    p.setup.length ? h('div', { class: 'pf-row' }, h('span', { class: 'k' }, 'Setup'), h('dl', { class: 'setup' }, p.setup.flatMap(x => [h('dt', {}, x.label), h('dd', {}, x.value)]))) : null,
    S.free && u.canEdit && S.space ? accountRow() : null,
    u.canEdit ? h('div', { class: 'row wrap', style: { gap: '22px', marginTop: '34px' } },
      h('button', { class: 'link', onclick: () => editProfile(u) }, empty ? 'Tell people who you are' : 'Edit profile'),
      S.user && u.name === S.user.name ? h('button', { class: 'link', onclick: () => openAppearance() }, 'Appearance') : null,
      S.user && u.name === S.user.name && S.mode === 'org' ? h('button', { class: 'link', onclick: signOut }, 'Sign out') : null) : null);
}

async function signOut() {
  await api('/logout', { method: 'POST' }); // api() also forgets the cached answers of the person who just left
  S.user = null; S.space = null;
  window.dispatchEvent(new Event('pry:me'));
  location.hash = S.free ? '#/' : '#/login';
}

// Everything you own sits inside your account, and a project can only be public if your account is. Your other projects stay private.
function accountRow() {
  const pub = S.space === 'public';
  return h('div', { class: 'pf-row' }, h('span', { class: 'k' }, 'Account'),
    h('div', { class: 'col', style: { gap: '8px', alignItems: 'flex-start' } },
      h('div', { class: 'row', style: { gap: '8px' } }, visBadge(S.space)),
      h('p', { class: 'hint', style: { margin: 0 } }, pub
        ? 'Your account is public: anyone with your profile link sees this page (your details, activity and stats) and the projects you marked public. Projects you have not marked public stay private.'
        : 'Your account is private, so people who are not signed in cannot see this page, and none of your projects can be public, even ones marked public. Make it public to share your profile and public projects. Projects you have not marked public stay private.'),
      pub ? h('div', { class: 'row', style: { gap: '8px', alignSelf: 'stretch' } }, h('input', { class: 'input grow', readonly: true, value: `${location.origin}/u/${S.user.name}`, onfocus: e => e.target.select() }), h('button', { class: 'btn sm', onclick: () => copy(`${location.origin}/u/${S.user.name}`, 'Profile link copied') }, icon('copy'), 'Copy link')) : null,
      h('button', { class: 'btn sm', onclick: async () => {
        if (pub && !await modal('Make your account private?', h('p', { style: { margin: 0 } }, 'Every project you made public will be hidden from people who are not on it, until you make your account public again.'), [{ label: 'Cancel', value: false }, { label: 'Make private', class: 'primary', value: true }])) return;
        try { await api(`/node/${encodeURIComponent(S.user.name)}/visibility`, { method: 'PUT', body: { visibility: pub ? 'private' : 'public' } }); toast(pub ? 'Your account is private' : 'Your account is public'); setTimeout(() => location.reload(), 600); } catch (e) { toast(e.message, true); }
      } }, pub ? 'Make account private' : 'Make account public')));
}

async function editProfile(u) {
  const p = JSON.parse(JSON.stringify(u.profile));
  const text = (k, ph, extra = {}) => h('input', { class: 'input', value: p[k] || '', placeholder: ph, oninput: e => { p[k] = e.target.value; }, ...extra });
  const list = (k, ph) => h('input', { class: 'input', value: (p[k] || []).join(', '), placeholder: ph, oninput: e => { p[k] = e.target.value.split(',').map(s => s.trim()).filter(Boolean); } });
  const setupBox = h('div', { class: 'col', style: { gap: '8px' } });
  const drawSetup = () => setupBox.replaceChildren(...p.setup.map((x, i) => h('div', { class: 'row' },
    h('input', { class: 'input', style: { maxWidth: '150px' }, placeholder: 'Editor', value: x.label, oninput: e => { x.label = e.target.value; } }),
    h('input', { class: 'input', placeholder: 'Neovim, Gruvbox, JetBrains Mono', value: x.value, oninput: e => { x.value = e.target.value; } }),
    h('button', { class: 'btn ghost sm', onclick: () => { p.setup.splice(i, 1); drawSetup(); } }, 'Remove'))),
  h('button', { class: 'btn sm', style: { alignSelf: 'flex-start' }, onclick: () => { p.setup.push({ label: '', value: '' }); drawSetup(); } }, 'Add a line'));
  drawSetup();
  const field = (l, el, hint) => h('div', { class: 'field' }, h('label', {}, l), el, hint ? h('span', { class: 'hint' }, hint) : null);
  const ok = await modal('Your profile', h('div', { class: 'col' },
    field('Name', text('display', u.name)),
    field('About you', h('textarea', { class: 'input', rows: 3, style: { fontFamily: 'var(--font)' }, value: p.bio || '', placeholder: 'What you build, what you care about', oninput: e => { p.bio = e.target.value; } })),
    h('div', { class: 'row wrap' }, h('div', { class: 'grow' }, field('Where you are from', text('location', 'Pune, India'))), h('div', { class: 'grow' }, field('Website', text('website', 'https://…')))),
    field('Stack', list('stack', 'Go, TypeScript, Postgres'), 'Comma separated.'),
    field('Setup', setupBox, 'The tools you work with: editor, OS, terminal, keyboard, anything.'),
    field('Also commits as', list('aliases', 'Jane Doe, jane@work.com'), 'Names or emails your moments carry when they differ from @' + u.name + '. They count toward your graph.')),
  [{ label: 'Cancel', value: false }, { label: 'Save', class: 'primary', run: async () => {
    try { await api(`/users/${encodeURIComponent(u.name)}/profile`, { method: 'PUT', body: p }); return true; } catch (e) { toast(e.message, true); return false; }
  } }]);
  if (ok) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// ---------- the climb ----------
// Your year as a hillside you are climbing. The line is every moment you have saved, added up from a year ago to today,
// so it only ever goes up: steep where you worked a lot, flat where you rested, amber where a week was on fire.
// Flags mark the milestones you passed. A dotted route runs ahead to the next flag, so there is always one clear next
// step. With nothing saved yet the hill is bare and the route starts at your feet, with a spark walking up it.
const MOMENT_STEPS = [1, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const STREAK_STEPS = [1, 3, 7, 14, 30, 60, 100, 200, 365];
function ladder(v, steps) {
  const next = steps.find(s => s > v);
  const prev = [...steps].reverse().find(s => s <= v) ?? 0;
  return { next, frac: next ? (v - prev) / (next - prev) : 1 };
}

function countUp(el, to) {
  if (reduced() || to < 2) { el.textContent = num(to); return; }
  const t0 = performance.now(), dur = 1500;
  const tick = now => { const k = Math.min(1, (now - t0 - 200) / dur); el.textContent = num(Math.round(to * (1 - (1 - Math.max(0, k)) ** 3))); if (k < 1) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

function dialPanel(u, act) {
  const [y, m, d] = act.today.split('-').map(Number);
  const N = 365, W = 600, H = 346, X0 = 8, TODAY = 452, XEND = 584, TOP = 62, BASE = 262, GROUND = 298, LAB = 334;
  const empty = act.year === 0;
  const days = Array.from({ length: N }, (_, i) => { const date = new Date(y, m - 1, d - (N - 1 - i)); return { date, n: act.days[ymd(date)] || 0 }; });
  const cum = []; days.reduce((a, x, i) => (cum[i] = a + x.n), 0);
  const maxDay = Math.max(1, ...days.map(x => x.n));
  const todayN = days[N - 1].n;
  const goalM = ladder(act.total, MOMENT_STEPS), goalS = ladder(act.current, STREAK_STEPS);
  const left = goalM.next ? Math.max(1, goalM.next - act.total) : 0;
  const topVal = goalM.next ? act.year + left : Math.max(1, act.year) * 1.2; // the top of the hill is the next flag
  const X = i => X0 + i / (N - 1) * (TODAY - X0);
  const Y = v => BASE - v / topVal * (BASE - TOP);
  const when = date => date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'climb' + (empty ? ' bare' : ''), role: 'img',
    'aria-label': empty ? 'An empty year: a bare hill with a dotted route to the first flag' : plural(act.year, 'moment', 'moments') + ' in the last year, climbing toward ' + (goalM.next ? num(goalM.next) + ' moments' : 'the top') });
  svg.append(sv('defs', {}, sv('linearGradient', { id: 'climbfill', x1: 0, y1: 0, x2: 0, y2: 1 },
    sv('stop', { offset: '0%', style: 'stop-color:var(--ember);stop-opacity:.4' }), sv('stop', { offset: '100%', style: 'stop-color:var(--ember);stop-opacity:0' }))));

  // the ground: one tick per day, lit amber when something was saved
  svg.append(sv('line', { x1: X0, y1: GROUND + 2, x2: TODAY, y2: GROUND + 2, class: 'c-ground' }));
  days.forEach((x, i) => svg.append(sv('line', { x1: X(i), y1: GROUND, x2: X(i), y2: GROUND - (x.n ? 4 + 12 * Math.sqrt(x.n / maxDay) : 2.5), class: 'c-tick' + (x.n ? ' lit' : ''), style: `--i:${i}` })));
  days.forEach((x, i) => { if (x.date.getDate() === 1 && i > 12 && i < N - 12) svg.append(sv('text', { x: X(i), y: LAB, class: 'c-lab', 'text-anchor': 'middle' }, x.date.toLocaleDateString(undefined, { month: 'short' }))); });

  // the ascent
  const marks = []; for (let i = N - 1; i >= 0; i -= 7) marks.unshift(i); if (marks[0] !== 0) marks.unshift(0);
  const pts = marks.map(i => [X(i), Y(cum[i])]);
  const seg = (a, b) => { const mx = (a[0] + b[0]) / 2; return ` C${mx.toFixed(1)},${a[1].toFixed(1)} ${mx.toFixed(1)},${b[1].toFixed(1)} ${b[0].toFixed(1)},${b[1].toFixed(1)}`; };
  const youY = empty ? BASE : Y(act.year);
  if (!empty) {
    let line = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let k = 1; k < pts.length; k++) line += seg(pts[k - 1], pts[k]);
    svg.append(sv('path', { d: `${line} L${TODAY},${BASE} L${X0},${BASE} Z`, class: 'c-fill' }), sv('path', { d: line, pathLength: 1, class: 'c-line' }));
    for (let k = 1; k < marks.length; k++) { // a week with four or more active days burns amber
      const active = days.slice(marks[k - 1] + (k > 1 ? 1 : 0), marks[k] + 1).filter(x => x.n).length;
      if (active >= 4) svg.append(sv('path', { d: `M${pts[k - 1][0].toFixed(1)},${pts[k - 1][1].toFixed(1)}${seg(pts[k - 1], pts[k])}`, class: 'c-hot' }));
    }
  } else svg.append(sv('line', { x1: X0, y1: BASE, x2: TODAY, y2: BASE, class: 'c-flat' }));

  // flags for the milestones passed this year (the newest few, kept apart)
  const base = act.total - act.year;
  let lastX = Infinity;
  [...MOMENT_STEPS].reverse().filter(s => s >= 10 && s > base && s <= act.total).forEach(s => {
    const i = cum.findIndex(c => base + c >= s), fx = X(i), fy = Y(cum[i]);
    if (lastX - fx < 54 && lastX !== Infinity) return;
    lastX = fx;
    svg.append(sv('g', { class: 'c-flag', style: `--i:${i}` }, sv('title', {}, `${num(s)} moments · ${when(days[i].date)}`),
      sv('line', { x1: fx, y1: fy, x2: fx, y2: fy - 26, class: 'c-pole' }), sv('path', { d: `M${fx},${fy - 26} l11,4.5 l-11,4.5 z`, class: 'c-pen' }),
      sv('text', { x: fx, y: fy - 32, class: 'c-num', 'text-anchor': 'middle' }, num(s))));
  });

  // the route ahead, and the next flag at the end of it
  const you = [TODAY, youY];
  if (goalM.next) {
    const route = `M${you[0]},${you[1]} C${you[0] + 64},${you[1] - 6} ${XEND - 70},${TOP + 56} ${XEND},${TOP}`;
    svg.append(sv('path', { d: route, class: 'c-future' }),
      sv('g', { class: 'c-flag goal' }, sv('title', {}, `${num(goalM.next)} moments: ${num(left)} to go`),
        sv('line', { x1: XEND, y1: TOP, x2: XEND, y2: TOP - 30, class: 'c-pole' }), sv('path', { d: `M${XEND},${TOP - 30} l12,5 l-12,5 z`, class: 'c-pen' }),
        sv('text', { x: XEND, y: TOP - 38, class: 'c-num', 'text-anchor': 'end' }, goalM.next === 1 ? 'first moment' : num(goalM.next)),
        sv('text', { x: XEND - 12, y: TOP + 20, class: 'c-lab', 'text-anchor': 'end' }, num(left) + ' to go')));
    if (empty && !reduced()) svg.append(sv('circle', { r: 3.6, class: 'c-spark' }, sv('animateMotion', { dur: '3.8s', repeatCount: 'indefinite', path: route })));
  }
  svg.append(sv('circle', { cx: you[0], cy: you[1], r: 9, class: 'c-ring' + (todayN ? '' : ' wait') }), sv('circle', { cx: you[0], cy: you[1], r: 4.6, class: 'c-you' }, sv('title', {}, todayN ? 'Today: ' + plural(todayN, 'moment', 'moments') : 'Today: nothing saved yet')),
    sv('text', { x: you[0], y: you[1] + 24, class: 'c-lab', 'text-anchor': 'middle' }, 'today'));

  // reading the hill: move along it and the heading tells you that day
  const cross = sv('line', { y1: TOP - 10, y2: GROUND, class: 'c-cross' }), spot = sv('circle', { r: 4, class: 'c-spot' });
  cross.style.display = spot.style.display = 'none';
  const hit = sv('rect', { x: X0, y: TOP - 20, width: TODAY - X0, height: GROUND - TOP + 24, fill: 'transparent' });
  const read = h('span', { class: 'climb-read' });
  hit.addEventListener('pointermove', e => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(N - 1, Math.round((px - X0) / (TODAY - X0) * (N - 1))));
    cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); spot.setAttribute('cx', X(i)); spot.setAttribute('cy', empty ? BASE : Y(cum[i]));
    cross.style.display = spot.style.display = '';
    read.textContent = `${when(days[i].date)}: ${days[i].n ? plural(days[i].n, 'moment', 'moments') : 'nothing saved'}${cum[i] ? `, ${num(cum[i])} so far` : ''}`;
  });
  hit.addEventListener('pointerleave', () => { cross.style.display = spot.style.display = 'none'; read.textContent = ''; });
  svg.append(cross, spot, hit);

  const big = h('span', { class: 'climb-n' + (empty ? ' small' : '') }, empty ? 'Day one' : '0');
  if (!empty) countUp(big, act.year);
  const head = h('div', { class: 'climb-head' }, big,
    h('span', { class: 'climb-c' }, empty ? 'The first flag is one moment away.' : (act.year === 1 ? 'moment' : 'moments') + ' in the last year' + (act.current > 1 ? `, ${act.current} days running` : '')), read);

  const goal = (label, right, frac) => h('div', { class: 'goal' }, h('span', {}, label), h('span', { class: 'to' }, right), h('div', { class: 'gl-line' }, h('i', { style: { width: Math.max(2, frac * 100) + '%' } })));
  const goals = h('div', { class: 'goals' },
    goalM.next ? goal(goalM.next === 1 ? 'Your first moment' : num(goalM.next) + ' moments', goalM.next === 1 ? 'one command' : num(left) + ' to go', goalM.frac) : null,
    goalS.next ? goal(act.current ? goalS.next + '-day streak' : 'Start a streak', act.current ? (goalS.next - act.current) + ' to go' : 'save one today', goalS.frac) : null);
  const cmd = 'pry save -m "what changed"';
  const nudge = u.canEdit
    ? h('div', { class: 'nudge' },
      h('p', {}, todayN ? (act.current > 1 ? `Today is on the board, ${act.current} days in a row. Come back tomorrow to keep climbing.` : 'Today is on the board. Come back tomorrow and the streak begins.')
        : empty ? 'The first step takes one command.' : 'Nothing saved today yet. One moment takes the next step.'),
      todayN ? null : h('div', { class: 'cmdline' }, h('code', {}, cmd), h('button', { class: 'link', onclick: () => copy(cmd, 'Command copied') }, 'Copy')))
    : empty ? h('div', { class: 'nudge' }, h('p', {}, 'No moments in the projects you can see yet.')) : null;
  return h('div', { class: 'dialpanel' }, head, svg, nudge, goals);
}

// ---------- the numbers, as a sentence ----------
function ledger(act) {
  if (!act.total) return null;
  const b = v => h('b', {}, typeof v === 'number' ? num(v) : v);
  const day = act.busiestDay ? new Date(act.busiestDay + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
  const w = (n, one, many) => (n === 1 ? one : many);
  return h('p', { class: 'pf-ledger' }, b(act.total), w(act.total, ' moment', ' moments'), ' in all, on ', b(act.activeDays), w(act.activeDays, ' day', ' days'), ' of the last 365. Longest streak ', b(act.longest), w(act.longest, ' day', ' days'),
    '. Busiest day ', b(day), ' with ', b(act.busiestN), '. ', b(act.work.prs), w(act.work.prs, ' pull request', ' pull requests'), ' opened, ', b(act.work.merged), ' merged, and ', b(act.work.reviews + act.work.comments), ' reviews and comments.');
}

function openWork(work) {
  const col = (title, list) => list.length ? h('div', { class: 'flat' }, h('h3', { class: 'pf-sub' }, title), list.map(t => threadRow(t, t.repo))) : null;
  return h('section', { class: 'pf-sec' }, h('h2', { class: 'pf-h' }, 'Open work across your projects'),
    h('div', { class: work.mine.length && work.review.length ? 'pf-two' : '' }, col('Yours', work.mine), col('Waiting for a review', work.review)));
}

// ---------- where the work went ----------
function repoBars(act) {
  let mode = 'year';
  const box = h('div', { class: 'bars' });
  const tg = h('div', { class: 'toggle' });
  const draw = () => {
    tg.replaceChildren(...[['year', 'Last year'], ['moments', 'All time']].map(([k, l]) => h('button', { class: mode === k ? 'on' : '', onclick: () => { mode = k; draw(); } }, l)));
    const list = [...act.repos].sort((a, b) => b[mode] - a[mode]).filter(r => r[mode] > 0).slice(0, 8);
    const max = Math.max(1, ...list.map(r => r[mode]));
    box.replaceChildren(...(list.length ? list : [null]).map(r => !r ? h('p', { class: 'dim' }, 'Nothing in this period.') :
      h('a', { class: 'bar', href: href('/p/' + r.name) },
        h('span', { class: 'bn ellipsis' }, r.name), h('span', { class: 'bc' }, num(r[mode])),
        h('i', { class: 'bl', style: { width: Math.max(2, r[mode] / max * 100) + '%' } }),
        h('span', { class: 'bh' }, `${r.share}% of its moments are yours, last ${ago(r.last)}`))));
  };
  draw();
  return h('section', { class: 'pf-sec' }, h('div', { class: 'row wrap' }, h('h2', { class: 'pf-h' }, 'Where the work went'), h('span', { class: 'spacer' }), tg), box);
}

// ---------- when they work ----------
function rhythm(act) {
  const rows = act.hours.map(r => r.reduce((a, b) => a + b, 0));
  const cols = Array.from({ length: 24 }, (_, hr) => act.hours.reduce((a, r) => a + r[hr], 0));
  const max = Math.max(1, ...act.hours.flat());
  let best = 0, bestAt = 0;
  for (let i = 0; i < 24; i++) { const s = cols[i] + cols[(i + 1) % 24] + cols[(i + 2) % 24]; if (s > best) { best = s; bestAt = i; } }
  const pad = n => String(n).padStart(2, '0');
  const svg = sv('svg', { viewBox: '0 0 330 130', class: 'rhythm', role: 'img', 'aria-label': 'Moments by weekday and hour' });
  act.hours.forEach((row, r) => {
    svg.append(sv('text', { x: 0, y: 14 + r * 16, class: 'gl' }, DOW[r].slice(0, 3)));
    row.forEach((n, c) => svg.append(sv('circle', { cx: 40 + c * 12 + 6, cy: 10 + r * 16, r: n ? 1.8 + 4.2 * Math.sqrt(n / max) : 1, class: 'gd l' + (n ? Math.min(4, 1 + Math.floor(3.99 * n / max)) : 0) },
      sv('title', {}, `${plural(n, 'moment', 'moments')} · ${DOW[r]}s at ${pad(c)}:00`))));
  });
  [0, 6, 12, 18].forEach(hr => svg.append(sv('text', { x: 40 + hr * 12, y: 126, class: 'gl' }, pad(hr) + 'h')));
  const topDay = rows.indexOf(Math.max(...rows));
  return h('section', { class: 'pf-sec' },
    h('h2', { class: 'pf-h' }, 'When the work happens'),
    h('div', { class: 'scrollx' }, svg),
    best ? h('p', { class: 'dim', style: { margin: '6px 0 0' } }, `Mostly ${DOW[topDay]}s, with the busiest stretch around ${pad(bestAt)}:00 to ${pad((bestAt + 3) % 24)}:00.`) : null);
}

function recent(act) {
  return h('section', { class: 'pf-sec' }, h('h2', { class: 'pf-h' }, 'Recent moments'),
    h('div', { class: 'recs' }, act.recent.slice(0, 8).map(m => h('a', { class: 'rec', href: href(`/p/${m.repo}/moment`, { id: m.id }) },
      h('span', { class: 'rm ellipsis' }, m.msg), h('span', { class: 'rr ellipsis' }, m.repo), h('time', {}, ago(m.time))))));
}

function languages(act) {
  if (!act.langs.length) return h('section', { class: 'pf-sec' }, h('h2', { class: 'pf-h' }, 'Languages'), h('p', { class: 'dim' }, 'No source files recognised yet.'));
  const color = i => `hsl(${(150 + i * 47) % 360} 38% ${i ? 48 : 34}%)`;
  return h('section', { class: 'pf-sec' }, h('h2', { class: 'pf-h' }, 'Languages'),
    h('div', { class: 'langbar' }, act.langs.map((l, i) => h('i', { style: { width: l.pct + '%', background: color(i) }, title: `${l.name} ${l.pct}%` }))),
    h('div', { class: 'langs' }, act.langs.map((l, i) => h('div', {}, h('i', { class: 'swdot', style: { background: color(i) } }), h('span', { class: 'grow' }, l.name), h('span', { class: 'dim' }, l.pct + '%')))),
    h('p', { class: 'dim small', style: { margin: '10px 0 0' } }, 'Weighted by how much of each project is yours, so a big project you barely touched doesn’t drown out the one you wrote.'));
}
