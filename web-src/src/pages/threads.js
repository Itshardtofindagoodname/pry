import { h, icon, fill, ago, plural, modal, confirmBox, toast } from '../ui.js';
import { S, api, href, go } from '../api.js';
import { renderMarkdown } from '../md.js';

const canAct = () => S.mode === 'local' || !!S.user;
const KIND = { pr: { one: 'pull request', list: 'pulls', page: 'pull', newp: 'newpull', icon: 'pr', title: 'Pull requests' }, issue: { one: 'issue', list: 'issues', page: 'issue', newp: 'newissue', icon: 'issue', title: 'Issues' } };

function stateIcon(t) {
  const [name, cls] = t.state === 'merged' ? ['merge', 'merged'] : t.state === 'closed' ? [t.kind === 'pr' ? 'pr' : 'check', 'closed'] : [KIND[t.kind].icon, 'open'];
  return h('span', { class: 'tstate ' + cls, title: t.state }, icon(name));
}

const stateBadge = t => h('span', { class: 'tbadge ' + t.state }, icon(t.state === 'merged' ? 'merge' : t.kind === 'pr' ? 'pr' : 'issue'), t.state[0].toUpperCase() + t.state.slice(1));

export function threadRow(t, repo) {
  const pr = t.kind === 'pr';
  return h('a', { class: 'li trow', href: href(`/p/${repo}/${KIND[t.kind].page}`, { n: t.n }), style: { color: 'var(--text)' } },
    stateIcon(t),
    h('div', { class: 'grow' },
      h('div', { class: 'row wrap', style: { gap: '8px' } }, h('b', {}, t.title), t.labels.map(l => h('span', { class: 'chip' }, l)),
        t.review === 'approved' ? h('span', { class: 'badge ok' }, icon('check'), 'Approved') : t.review === 'changes' ? h('span', { class: 'badge warn' }, 'Changes requested') : null),
      t.summary ? h('div', { class: 'small ellipsis', style: { color: 'var(--text)', opacity: .8 } }, t.summary) : null,
      h('div', { class: 'small muted' }, `#${t.n} · ${t.author} · ${ago(t.updated)}`, pr ? ` · ${t.headRepo ? t.headRepo + ':' : ''}${t.headLane} → ${t.baseLane}` : '')),
    t.repo ? h('span', { class: 'chip plain' }, t.repo) : null,
    t.replies ? h('span', { class: 'small muted', style: { whiteSpace: 'nowrap' } }, icon('comment'), ' ', t.replies) : null);
}

// ---------- lists ----------
export async function threadsPage(box, R, q, kind) {
  const K = KIND[kind];
  const state = q.get('state') === 'done' ? 'done' : 'open';
  const d = await api(`/r/${R.name}/threads?kind=${kind}&state=${state === 'done' ? 'all' : 'open'}`);
  const items = d.items.filter(t => state === 'open' || t.state !== 'open');
  const c = d.counts[kind];
  const seg = h('div', { class: 'seg' },
    h('a', { class: state === 'open' ? 'on' : '', href: R.u(K.list) }, `${c.open} open`),
    h('a', { class: state === 'done' ? 'on' : '', href: R.u(K.list, { state: 'done' }) }, `${c.done} ${kind === 'pr' ? 'merged or closed' : 'closed'}`));
  fill(box,
    h('div', { class: 'row wrap', style: { marginBottom: '14px' } }, seg, h('span', { class: 'spacer' }),
      kind === 'pr' && R.fork && canAct() ? h('a', { class: 'btn', href: R.u(K.newp, { to: 'upstream' }) }, icon('pr'), `To ${R.fork.of}`) : null,
      canAct() && !R.meta.archived ? h('a', { class: 'btn primary', href: R.u(K.newp) }, icon('plus'), 'New ' + K.one) : null),
    items.length ? h('div', { class: 'card', style: { overflow: 'hidden' } }, items.map(t => threadRow(t, R.name)))
      : h('div', { class: 'empty card' }, h('h3', {}, state === 'open' ? `No open ${K.title.toLowerCase()}` : `Nothing ${kind === 'pr' ? 'merged or closed' : 'closed'} yet`),
        kind === 'pr' ? 'Propose a lane, or one from a fork, and talk it through here before it lands.' : 'Write down a problem or an idea. Add a short summary so nobody has to read the whole thread to catch up.'));
}

// ---------- new ----------
export async function newThreadPage(box, R, q, kind) {
  if (!canAct()) throw new Error('Sign in to open a ' + KIND[kind].one + '.');
  const title = h('input', { class: 'input', placeholder: kind === 'pr' ? 'What does this change?' : 'What is the problem or idea?' });
  const body = h('textarea', { class: 'input', rows: 8, style: { fontFamily: 'var(--font)' }, placeholder: 'Details. Markdown works.' });
  const labels = h('input', { class: 'input', placeholder: 'bug, docs, p1' });
  const canLabel = R.acc === 'write' || R.acc === 'admin';
  let target = R.name, base = null, fromRepo = '', fromLane = q.get('head') || '';
  const where = h('div', { class: 'col' });

  if (kind === 'pr') {
    const up = q.get('to') === 'upstream' && R.fork ? R.fork.of : null;
    target = up || R.name;
    const targetRefs = up ? await api(`/r/${encodeURIComponent(up)}/refs`) : R.refs;
    const forks = up ? [] : (await api(`/r/${R.name}/forks`).catch(() => ({ forks: [] }))).forks;
    const sources = up ? [R.name] : [R.name, ...forks.map(f => f.name)];
    const lanesOf = {};
    await Promise.all(sources.map(async s => { lanesOf[s] = s === R.name ? Object.keys(R.refs.lanes).sort() : Object.keys((await api(`/r/${encodeURIComponent(s)}/refs`).catch(() => ({ lanes: {} }))).lanes).sort(); }));
    fromRepo = up ? R.name : (q.get('repo') || R.name);
    const baseNames = Object.keys(targetRefs.lanes).sort();
    const defBase = (up ? targetRefs.default : R.meta.defaultLane) || baseNames[0] || 'main';
    const repoSel = h('select', { class: 'select', onchange: e => { fromRepo = e.target.value; drawLanes(); } }, sources.map(s => h('option', { value: s, selected: s === fromRepo }, s === R.name ? s + (up ? ' (this fork)' : ' (this project)') : s + ' (fork)')));
    const laneSel = h('select', { class: 'select', onchange: e => { fromLane = e.target.value; } });
    const baseSel = h('select', { class: 'select', onchange: e => { base = e.target.value; drawLanes(); } }, baseNames.map(n => h('option', { value: n, selected: n === defBase }, n)));
    base = baseSel.value || defBase;
    const drawLanes = () => {
      const ls = (lanesOf[fromRepo] || []).filter(l => !(fromRepo === target && l === base));
      if (!ls.includes(fromLane)) fromLane = ls.includes(q.get('head')) ? q.get('head') : ls.find(l => l !== defBase) || ls[0] || '';
      laneSel.replaceChildren(...ls.map(l => h('option', { value: l, selected: l === fromLane }, l)));
    };
    drawLanes();
    where.replaceChildren(h('div', { class: 'card pad row wrap' },
      h('span', { class: 'muted' }, 'Merge'), sources.length > 1 ? repoSel : h('b', {}, fromRepo), laneSel, h('span', { class: 'muted' }, 'into'),
      up ? h('b', {}, up + ' / ') : null, baseSel));
  }

  const submit = async () => {
    if (!title.value.trim()) { title.focus(); return toast('Give it a title first', true); }
    const payload = { kind, title: title.value.trim(), body: body.value, labels: canLabel ? labels.value.split(',').map(s => s.trim()).filter(Boolean) : [] };
    if (kind === 'pr') {
      if (!fromLane) return toast('There is no lane to propose yet. Make one first.', true);
      Object.assign(payload, { headLane: fromLane, baseLane: base, headRepo: fromRepo === target ? '' : fromRepo });
    }
    try {
      const r = await api(`/r/${encodeURIComponent(target)}/threads`, { method: 'POST', body: payload });
      go(`/p/${target}/${KIND[kind].page}`, { n: r.n });
    } catch (e) { toast(e.message, true); }
  };
  fill(box, h('div', { class: 'col', style: { maxWidth: '820px', gap: '16px' } },
    h('h2', {}, 'New ' + KIND[kind].one + (target !== R.name ? ` in ${target}` : '')),
    where, h('div', { class: 'field' }, h('label', {}, 'Title'), title),
    h('div', { class: 'field' }, h('label', {}, 'Description'), body),
    canLabel ? h('div', { class: 'field' }, h('label', {}, 'Labels'), labels) : null,
    h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, h('a', { class: 'btn', href: R.u(KIND[kind].list) }, 'Cancel'), h('button', { class: 'btn primary', onclick: submit }, icon('check'), 'Open ' + KIND[kind].one))));
  title.focus();
}

// ---------- one pull request or issue ----------
export async function threadPage(box, R, q) {
  const n = q.get('n');
  let tab = q.get('tab') || 'talk';
  let diffLoaded = null;
  async function load() {
    const d = await api(`/r/${R.name}/threads/${n}`);
    draw(d);
  }
  const reload = async () => { diffLoaded = null; try { await load(); } catch (e) { toast(e.message, true); } };
  const act = async (fn, ok) => { try { await fn(); if (ok) toast(ok); await reload(); } catch (e) { toast(e.message, true); } };
  const edit = body => api(`/r/${R.name}/threads/${n}`, { method: 'PATCH', body });

  function draw(d) {
    const t = d.thread, pr = t.kind === 'pr';
    const bodyCard = h('div', { class: 'card tl-item' },
      h('div', { class: 'tl-head' }, h('b', {}, t.author), h('span', { class: 'muted' }, ` opened ${ago(t.created)}`), h('span', { class: 'spacer' }),
        d.canEdit ? h('button', { class: 'btn ghost sm', onclick: () => editMain(t) }, icon('edit'), 'Edit') : null),
      t.body.trim() ? renderMarkdown(t.body, { repo: R.name, ref: '', dir: '' }) : h('div', { class: 'muted', style: { padding: '12px 16px' } }, 'No description.'));

    const timeline = h('div', { class: 'timeline' }, bodyCard, ...t.events.map(e => event(e, t)));
    const text = h('textarea', { class: 'input', rows: 4, style: { fontFamily: 'var(--font)' }, placeholder: canAct() ? 'Leave a comment. Markdown works.' : 'Sign in to comment.', disabled: !canAct() });
    const composer = h('div', { class: 'card pad col' }, text, h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
      d.canEdit && t.state !== 'merged' ? h('button', { class: 'btn', onclick: () => act(() => edit({ state: t.state === 'open' ? 'closed' : 'open' }), t.state === 'open' ? 'Closed' : 'Reopened') }, t.state === 'open' ? 'Close ' + KIND[t.kind].one : 'Reopen') : null,
      h('button', { class: 'btn primary', disabled: !canAct(), onclick: () => { if (!text.value.trim()) return text.focus(); act(() => api(`/r/${R.name}/threads/${n}/comment`, { method: 'POST', body: { body: text.value } })); } }, icon('comment'), 'Comment')));

    const talk = h('div', { class: 'thr' },
      h('div', { class: 'col' }, timeline, R.meta.archived ? null : composer),
      h('aside', { class: 'col' }, pr ? mergeBox(d) : null, sideInfo(d)));

    const panes = { talk: () => talk };
    const tabs = h('nav', { class: 'tabs', style: { margin: '18px 0' } });
    const pane = h('div', {});
    const show = async name => {
      tab = name;
      [...tabs.children].forEach(a => a.classList.toggle('on', a.dataset.tab === name));
      if (name === 'changes') { pane.replaceChildren(h('div', { class: 'skel', style: { height: '120px' } })); pane.replaceChildren(await changesPane(d)); }
      else pane.replaceChildren(panes[name]());
    };
    if (pr) {
      panes.moments = () => momentsPane(d);
      [['talk', 'Conversation', 'comment'], ['changes', 'Changes', 'file'], ['moments', `Moments (${d.status.ahead.length})`, 'clock']].forEach(([id, label, ic]) =>
        tabs.append(h('a', { class: 'tab' + (tab === id ? ' on' : ''), href: '#', 'data-tab': id, onclick: e => { e.preventDefault(); show(id); } }, icon(ic), label)));
    }

    fill(box,
      h('div', { class: 'col', style: { gap: '10px', marginBottom: '14px' } },
        h('div', { class: 'row wrap', style: { gap: '12px' } }, h('h2', { class: 'ttitle' }, t.title, h('span', { class: 'muted' }, ' #' + t.n)), stateBadge(t)),
        h('div', { class: 'muted' }, pr ? [h('b', {}, t.author), ` wants to merge ${plural(d.status.ahead.length, 'moment', 'moments')} from `, laneLink(t.headRepo || R.name, t.headLane), ' into ', laneLink(R.name, t.baseLane),
          t.state === 'merged' ? [` · merged ${ago(t.mergedAt)} by `, h('b', {}, t.mergedBy), ` (${{ join: 'joined', squash: 'squashed', rebase: 'in a straight line' }[t.mergeHow] || t.mergeHow})`] : null] : [h('b', {}, t.author), ' opened this ' + ago(t.created)])),
      summaryCard(t, d.canEdit),
      pr ? tabs : h('div', { style: { height: '18px' } }),
      pane);
    if (pr) show(tab); else pane.append(talk);
  }

  const laneLink = (repoName, lane) => h('a', { class: 'chip', href: href(`/p/${repoName}/files`, { ref: lane }) }, icon('lane'), (repoName !== R.name ? repoName + ':' : '') + lane);

  function summaryCard(t, canEdit) {
    const card = h('section', { class: 'card tsummary' });
    const view = () => {
      card.replaceChildren(h('div', { class: 'row' }, h('span', { class: 'label' }, icon('zap'), ' Summary'), h('span', { class: 'hint' }, t.summary ? `by ${t.summaryBy} · ${ago(t.summaryAt)}` : 'separate from the conversation'), h('span', { class: 'spacer' }),
        canEdit ? h('button', { class: 'btn ghost sm', onclick: editing }, icon('edit'), t.summary ? 'Edit' : 'Write one') : null),
      t.summary ? h('p', { style: { margin: '6px 0 0', whiteSpace: 'pre-wrap' } }, t.summary)
        : h('p', { class: 'muted', style: { margin: '6px 0 0' } }, 'No summary yet. A few lines on where this stands, for people who won’t read the whole thread.'));
    };
    const editing = () => {
      const ta = h('textarea', { class: 'input', rows: 3, style: { fontFamily: 'var(--font)' }, value: t.summary || '', placeholder: 'Where does this stand? What is decided, what is still open?' });
      card.replaceChildren(h('div', { class: 'label' }, icon('zap'), ' Summary'), ta, h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '8px' } },
        h('button', { class: 'btn', onclick: view }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => act(() => edit({ summary: ta.value }), 'Summary saved') }, 'Save summary')));
      ta.focus();
    };
    view();
    return card;
  }

  async function editMain(t) {
    const title = h('input', { class: 'input', value: t.title }), body = h('textarea', { class: 'input', rows: 8, style: { fontFamily: 'var(--font)' }, value: t.body });
    const ok = await modal('Edit ' + KIND[t.kind].one, h('div', { class: 'col' }, h('div', { class: 'field' }, h('label', {}, 'Title'), title), h('div', { class: 'field' }, h('label', {}, 'Description'), body)),
      [{ label: 'Cancel', value: false }, { label: 'Save', class: 'primary', run: async () => { try { await edit({ title: title.value, body: body.value }); return true; } catch (e) { toast(e.message, true); return false; } } }]);
    if (ok) reload();
  }

  function event(e, t) {
    const who = h('b', {}, e.author || 'the lane');
    if (e.kind === 'comment') return h('div', { class: 'card tl-item' }, h('div', { class: 'tl-head' }, who, h('span', { class: 'muted' }, ` commented ${ago(e.time)}`)), renderMarkdown(e.body, { repo: R.name, ref: '', dir: '' }));
    if (e.kind === 'review') {
      const label = { approve: ['approved', 'ok'], changes: ['asked for changes', 'warn'], comment: ['reviewed', ''] }[e.verdict] || ['reviewed', ''];
      return h('div', { class: 'card tl-item' },
        h('div', { class: 'tl-head' }, who, h('span', { class: 'muted' }, ` ${label[0]} ${ago(e.time)}`), label[1] ? h('span', { class: 'badge ' + label[1] }, label[0]) : null),
        e.body ? renderMarkdown(e.body, { repo: R.name, ref: '', dir: '' }) : null,
        (e.comments || []).length ? h('div', { class: 'rv-comments' }, e.comments.map(c => h('div', { class: 'rvc' }, h('code', { class: 'muted' }, `${c.path}:${c.line}`), h('div', {}, c.text)))) : null);
    }
    const text = e.kind === 'push' ? ['updated to ', h('span', { class: 'sha' }, (e.head || '').slice(0, 8)), e.body ? ' · ' + e.body : ''] : e.body === 'merged' ? 'merged this' : e.body === 'closed' ? 'closed this' : 'reopened this';
    return h('div', { class: 'tl-note' }, icon(e.kind === 'push' ? 'lane' : e.body === 'merged' ? 'merge' : 'clock'), who, ' ', text, h('span', { class: 'muted' }, ' · ' + ago(e.time)));
  }

  function sideInfo(d) {
    const t = d.thread;
    const labels = h('div', { class: 'row wrap', style: { gap: '6px' } }, t.labels.length ? t.labels.map(l => h('span', { class: 'chip' }, l)) : h('span', { class: 'hint' }, 'None'));
    return h('div', { class: 'card pad col', style: { gap: '10px' } },
      h('div', {}, h('div', { class: 'row' }, h('span', { class: 'label' }, 'Labels'), h('span', { class: 'spacer' }),
        (R.acc === 'write' || R.acc === 'admin') ? h('button', { class: 'btn ghost sm', onclick: async () => {
          const input = h('input', { class: 'input', value: t.labels.join(', '), placeholder: 'bug, docs, p1' });
          const ok = await modal('Labels', h('div', { class: 'field' }, h('label', {}, 'Comma separated'), input), [{ label: 'Cancel', value: false }, { label: 'Save', class: 'primary', value: true }]);
          if (ok) act(() => edit({ labels: input.value.split(',').map(s => s.trim()).filter(Boolean) }));
        } }, icon('edit')) : null), labels),
      h('div', {}, h('div', { class: 'label' }, 'Opened by'), h('a', { href: href('/u/' + t.author) }, t.author)));
  }

  function mergeBox(d) {
    const t = d.thread, st = d.status;
    if (t.state === 'merged') return h('div', { class: 'card pad col merge ok' }, h('b', {}, icon('merge'), ' Merged'), h('span', { class: 'muted small' }, `into ${t.baseLane} by ${t.mergedBy} ${ago(t.mergedAt)}`));
    if (t.state === 'closed') return h('div', { class: 'card pad col merge' }, h('b', {}, 'Closed'), h('span', { class: 'muted small' }, 'Reopen it to merge.'));
    const allowed = { join: st.mergeable, squash: st.mergeable, rebase: !st.rebaseNote };
    let how = allowed.join ? 'join' : allowed.rebase ? 'rebase' : 'join';
    const msg = h('input', { class: 'input', placeholder: `Merge #${t.n}: ${t.title}` });
    const choices = h('div', { class: 'col', style: { gap: '8px' } });
    const draw = () => choices.replaceChildren(...[['join', 'Join', 'Keep every moment and add one joining moment.'], ['squash', 'Squash', 'One new moment with the whole change.'], ['rebase', 'Straight line', 'Replay each moment on top. No joining moment, history stays linear.']].map(([k, l, hint]) =>
      h('div', { class: 'choice' + (how === k ? ' on' : '') + (allowed[k] ? '' : ' off'), title: allowed[k] ? '' : (k === 'rebase' ? st.rebaseNote : 'Conflicts with ' + t.baseLane), onclick: () => { if (allowed[k]) { how = k; draw(); } } }, h('b', {}, l), h('span', { class: 'hint' }, hint))));
    draw();
    const status = st.baseGone ? h('div', { class: 'err' }, `The lane “${t.baseLane}” doesn’t exist any more.`)
      : st.conflicts.length ? h('div', { class: 'col', style: { gap: '6px' } }, h('b', { class: 'err' }, 'Conflicts with ' + t.baseLane), st.conflicts.map(c => h('code', {}, c)),
        d.canMerge ? [h('a', { class: 'btn primary', href: R.u('resolve', { n: t.n }) }, icon('merge'), 'Resolve conflicts here'), h('span', { class: 'hint' }, 'Pick a side or both for every clash, then merge in one step. Or fix them locally and push; this page updates by itself.')]
          : h('span', { class: 'hint' }, `Someone with write access has to settle them, or fix them locally and push.`))
      : h('div', { class: 'ok' }, icon('check'), st.fast ? ` Ready. ${t.baseLane} hasn’t moved, so it just moves forward.` : ` Ready to merge. ${t.baseLane} has ${plural(st.behind, 'newer moment', 'newer moments')}, and none of them clash.`);
    return h('div', { class: 'card pad col merge' }, status,
      d.canMerge ? [choices, h('div', { class: 'field' }, h('label', {}, 'Message'), msg),
        h('button', { class: 'btn primary', disabled: st.baseGone || (!allowed.join && !allowed.rebase), onclick: async () => {
          if (!await confirmBox('Merge #' + t.n + '?', `This changes ${t.baseLane} for everyone.`, 'Merge')) return;
          act(() => api(`/r/${R.name}/threads/${n}/merge`, { method: 'POST', body: { how, message: msg.value } }), 'Merged');
        } }, icon('merge'), 'Merge')] : h('span', { class: 'hint' }, 'Someone with write access has to merge this.'));
  }

  function momentsPane(d) {
    const ahead = d.status.ahead;
    return h('div', { class: 'card', style: { overflow: 'hidden' } }, ahead.length ? ahead.map(m => h('a', { class: 'li', style: { color: 'var(--text)' }, href: R.u('moment', { id: m.id }) },
      h('span', { class: 'dot' }), h('span', { class: 'grow' }, m.msg.split('\n')[0]), h('span', { class: 'small muted' }, m.author + ' · ' + ago(m.time)), h('span', { class: 'sha' }, m.id.slice(0, 8)))) : h('div', { class: 'empty' }, 'No moments of its own.'));
  }

  // ---- the diff, with line comments that wait in a draft until the whole review is sent ----
  async function changesPane(d) {
    const t = d.thread;
    diffLoaded = diffLoaded || await api(`/r/${R.name}/threads/${n}/diff`);
    const key = `pry-review:${R.name}:${n}`;
    let store = { body: '', verdict: 'comment', comments: [] };
    try { store = { ...store, ...JSON.parse(localStorage.getItem(key) || '{}') }; } catch { /* no saved draft */ }
    const save = () => { try { (store.comments.length || store.body) ? localStorage.setItem(key, JSON.stringify(store)) : localStorage.removeItem(key); } catch { /* storage blocked */ } updateBtn(); };
    const submitted = t.events.filter(e => e.kind === 'review').flatMap(e => (e.comments || []).map(c => ({ ...c, author: e.author, time: e.time })));
    const canReview = canAct() && t.state === 'open' && !R.meta.archived;

    const body = h('textarea', { class: 'input', rows: 3, style: { fontFamily: 'var(--font)' }, placeholder: 'Overall thoughts (optional if you left line comments)', value: store.body, oninput: e => { store.body = e.target.value; save(); } });
    const verdicts = h('div', { class: 'seg' });
    const drawV = () => verdicts.replaceChildren(...[['comment', 'Comment'], ['approve', 'Approve'], ['changes', 'Request changes']].filter(([k]) => k === 'comment' || d.canMerge).map(([k, l]) => h('button', { class: store.verdict === k ? 'on' : '', onclick: () => { store.verdict = k; save(); drawV(); } }, l)));
    drawV();
    const send = h('button', { class: 'btn primary', onclick: async () => {
      try {
        await api(`/r/${R.name}/threads/${n}/review`, { method: 'POST', body: { verdict: store.verdict, body: store.body, comments: store.comments } });
        store = { body: '', verdict: 'comment', comments: [] }; save(); toast('Review sent as one update'); tab = 'talk'; reload();
      } catch (e) { toast(e.message, true); }
    } });
    const updateBtn = () => { send.replaceChildren(icon('check'), `Send review${store.comments.length ? ` (${plural(store.comments.length, 'line comment', 'line comments')})` : ''}`); };
    updateBtn();

    const files = diffLoaded.files;
    const ctx = { submitted, drafts: store.comments, canComment: canReview, save };
    return h('div', {},
      canReview ? h('div', { class: 'card pad col', style: { marginBottom: '16px' } },
        h('div', { class: 'row wrap' }, h('b', {}, 'Your review'), h('span', { class: 'hint' }, 'Click a line number in the diff to comment. Nothing is sent until you press Send, and the draft survives a reload.'), h('span', { class: 'spacer' }), verdicts),
        body, h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, send)) : null,
      h('div', { class: 'row small muted', style: { margin: '0 4px 10px' } }, plural(files.length, 'file', 'files') + ' changed'),
      files.length ? files.map(f => diffFile(f, ctx)) : h('div', { class: 'empty card' }, 'Nothing differs from the base lane.'));
  }

  await load(); // everything above is defined by now
}

function diffFile(f, ctx) {
  const rows = {}, holders = {};
  const diff = h('div', { class: 'diff' });
  const body = h('div', {});
  let open = true;
  const caret = icon('down');
  const head = h('div', { class: 'fhead', onclick: () => { open = !open; body.classList.toggle('hide', !open); caret.replaceChildren(icon(open ? 'down' : 'right').firstChild); } },
    caret, h('b', { class: 'mono grow ellipsis' }, f.path), h('span', { class: 'badge' }, f.kind), h('span', { class: 'pm' }, h('span', { class: 'p' }, '+' + f.add), ' ', h('span', { class: 'm' }, '-' + f.del)));
  if (f.binary) body.append(h('div', { class: 'empty small' }, 'Binary file changed'));
  else if (f.tooBig) body.append(h('div', { class: 'empty small' }, 'Too large to diff here'));

  const holder = line => { if (!holders[line]) { holders[line] = h('div', { class: 'cmts' }); rows[line].after(holders[line]); } return holders[line]; };
  const paint = line => {
    const mine = ctx.drafts.filter(c => c.path === f.path && c.line === line);
    const sent = ctx.submitted.filter(c => c.path === f.path && c.line === line);
    if (!mine.length && !sent.length) {
      const b = holders[line];
      if (b && !b.querySelector('.compose')) { b.remove(); delete holders[line]; } else if (b) b.querySelectorAll('.cmt').forEach(x => x.remove());
      return;
    }
    const box = holder(line);
    box.querySelectorAll('.cmt').forEach(x => x.remove());
    const compose = box.querySelector('.compose');
    const nodes = [...sent.map(c => h('div', { class: 'cmt' }, h('b', {}, c.author), h('span', { class: 'muted small' }, ' ' + ago(c.time)), h('div', {}, c.text))),
      ...mine.map(c => h('div', { class: 'cmt draft' }, h('div', { class: 'row' }, h('span', { class: 'badge' }, 'Draft'), h('span', { class: 'spacer' }),
        h('button', { class: 'btn ghost sm', title: 'Remove', onclick: () => { ctx.drafts.splice(ctx.drafts.indexOf(c), 1); ctx.save(); paint(line); } }, icon('x'))), h('div', {}, c.text)))];
    compose ? compose.before(...nodes) : box.append(...nodes);
  };
  const compose = line => {
    const box = holder(line);
    if (box.querySelector('.compose')) return box.querySelector('textarea').focus();
    const ta = h('textarea', { class: 'input', rows: 3, style: { fontFamily: 'var(--font)' }, placeholder: 'Comment on line ' + line });
    const done = () => { c.remove(); paint(line); };
    const c = h('div', { class: 'compose' }, ta, h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '6px' } },
      h('button', { class: 'btn sm', onclick: done }, 'Cancel'),
      h('button', { class: 'btn sm primary', onclick: () => { if (!ta.value.trim()) return ta.focus(); ctx.drafts.push({ path: f.path, line, text: ta.value.trim() }); ctx.save(); done(); } }, 'Add to review')));
    box.append(c);
    ta.focus();
  };

  f.hunks?.forEach(hk => {
    diff.append(h('div', { class: 'hunk' }, `@@ -${hk.os},${hk.ol} +${hk.ns},${hk.nl} @@`));
    let o = hk.os, nn = hk.ns;
    hk.lines.forEach(l => {
      const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : '';
      const line = nn;
      const mine = l.t !== '-' && ctx.canComment;
      const row = h('div', { class: 'ln ' + cls },
        h('span', {}, l.t === '+' ? '' : o),
        h('span', { class: mine ? 'can' : '', title: mine ? 'Comment on this line' : '', onclick: mine ? () => compose(line) : null }, l.t === '-' ? '' : nn),
        h('code', {}, l.s));
      diff.append(row);
      if (l.t !== '-') rows[line] = row;
      if (l.t !== '+') o++;
      if (l.t !== '-') nn++;
    });
  });
  if (f.hunks?.length) body.append(diff);
  Object.keys(rows).forEach(line => paint(+line));
  return h('div', { class: 'card', style: { overflow: 'hidden', marginBottom: '14px' } }, head, body);
}

// ---------- forks ----------
export function forkDialog(R) {
  const suggested = S.mode === 'org' ? `${R.name}-${S.user?.name || 'me'}` : `${R.name}-fork`;
  const name = h('input', { class: 'input', value: suggested });
  return modal('Fork ' + R.name, h('div', { class: 'col' },
    h('p', { class: 'muted', style: { margin: 0 } }, 'Your own copy, with all of its history and lanes. It starts private. Work on it freely, then propose your lanes back as a pull request.'),
    h('div', { class: 'field' }, h('label', {}, 'Name for your fork'), name)),
  [{ label: 'Cancel', value: false }, { label: 'Fork it', class: 'primary', run: async () => {
    try { const r = await api(`/r/${R.name}/fork`, { method: 'POST', body: { name: name.value.trim() } }); toast('Forked'); go('/p/' + r.name); return true; }
    catch (e) { toast(e.message, true); return false; }
  } }]);
}

const STATUS = { active: ['Active', 'ok'], quiet: ['Quiet', ''], dormant: ['Dormant', 'warn'], unchanged: ['Unchanged', ''] };

function spark(weeks) {
  const max = Math.max(1, ...weeks);
  return h('span', { class: 'spark', title: 'Moments of its own per week, last 12 weeks' }, weeks.map(w => h('i', { style: { height: Math.max(2, w / max * 18) + 'px', opacity: w ? 1 : .35 } })));
}

export async function forksPage(box, R) {
  const d = await api(`/r/${R.name}/forks`);
  let sort = 'recent', hideIdle = d.forks.length > 6;
  const list = h('div', { class: 'card', style: { overflow: 'hidden' } });
  const draw = () => {
    let fs = d.forks.filter(f => !hideIdle || f.ahead > 0);
    fs = [...fs].sort((a, b) => sort === 'ahead' ? b.ahead - a.ahead : sort === 'new' ? b.created - a.created : (b.last - a.last) || (b.created - a.created));
    list.replaceChildren(fs.length ? h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, ['Fork', 'Momentum', 'Against the original', 'Last change of its own', 'People'].map(x => h('th', {}, x)))),
      h('tbody', {}, fs.map(f => h('tr', {},
        h('td', {}, h('a', { href: href('/p/' + f.name) }, h('b', {}, f.name)), h('div', { class: 'hint' }, 'by ' + f.by)),
        h('td', {}, h('span', { class: 'badge ' + STATUS[f.status][1] }, STATUS[f.status][0]), ' ', spark(f.weeks)),
        h('td', {}, f.ahead ? h('b', { class: 'good' }, f.ahead + ' ahead') : h('span', { class: 'muted' }, 'nothing new'), h('span', { class: 'muted' }, ' · ' + f.behind + ' behind')),
        h('td', { class: 'muted' }, f.last ? ago(f.last) : 'never'),
        h('td', { class: 'muted small' }, f.authors.join(', ') || '-')))))
      : h('div', { class: 'empty' }, d.forks.length ? 'Every fork is an unchanged copy. Untick “hide unchanged” to see them.' : 'Nobody has forked this yet.'));
  };
  const sel = h('select', { class: 'select', onchange: e => { sort = e.target.value; draw(); } }, [['recent', 'Most recent change'], ['ahead', 'Most moments ahead'], ['new', 'Newest fork']].map(([v, l]) => h('option', { value: v }, l)));
  const idle = h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: hideIdle, onchange: e => { hideIdle = e.target.checked; draw(); } }), 'Hide unchanged forks');
  const up = d.upstream;
  fill(box,
    up ? h('div', { class: 'card pad row wrap', style: { marginBottom: '16px' } }, icon('fork'), h('span', {}, 'Forked from ', h('a', { href: href('/p/' + up.of) }, h('b', {}, up.of)), ` by ${up.by}. `, h('b', {}, `${up.ahead} ahead, ${up.behind} behind.`)), h('span', { class: 'spacer' }),
      up.behind && R.canWrite ? h('button', { class: 'btn', onclick: async () => { try { await api(`/r/${R.name}/sync`, { method: 'POST', body: {} }); toast('Up to date'); location.reload(); } catch (e) { toast(e.message, true); } } }, icon('download'), 'Sync with ' + up.of) : null,
      canAct() ? h('a', { class: 'btn primary', href: R.u('newpull', { to: 'upstream' }) }, icon('pr'), 'Propose to ' + up.of) : null) : null,
    h('div', { class: 'row wrap', style: { marginBottom: '14px' } }, h('h3', {}, plural(d.forks.length, 'fork', 'forks')), h('span', { class: 'muted small' }, 'ranked by what each one has actually done, not by when it was copied'), h('span', { class: 'spacer' }), idle, sel,
      canAct() ? h('button', { class: 'btn primary', onclick: () => forkDialog(R) }, icon('fork'), 'Fork') : null),
    list);
  draw();
}
