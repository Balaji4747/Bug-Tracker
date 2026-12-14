(() => {
  const STATUSES = [['todo', 'To Do'], ['blocked', 'Blocked'], ['up_next', 'Up Next'], ['in_progress', 'In Progress'],
    ['in_review', 'In Review'], ['reopened', 'Re Opened'], ['ready_for_qa', 'Ready for QA'], ['done', 'Done']];
  const SEVERITIES = ['low', 'medium', 'high', 'critical'];
  const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const root = document.getElementById('app');
  let me = null;
  let config = { name: 'BugTracker', color: null, logo: null };
  let cleanup = null; // removes listeners (e.g. paste) registered by the current view
  let boardFilters = { project: '', severity: '', assignee: '', label: '', q: '' };
  const emptyFilters = () => ({ project: '', severity: '', assignee: '', label: '', q: '' });

  // ---------- helpers (all text goes through textContent, so no XSS) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (opts.body instanceof FormData) init.body = opts.body;
    else if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
    const res = await fetch('/api' + path, init);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/login' && path !== '/me') { me = null; go('/login'); throw new Error('Not signed in'); }
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }
  function go(path) { history.pushState({}, '', path); render(); }
  const fmt = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString() : '');
  const opt = (value, label, sel) => h('option', { value, selected: sel }, label);
  const bugKey = (b) => `${b.project_key}-${b.id}`;
  const qsOf = (obj) => { const q = new URLSearchParams(Object.entries(obj).filter(([, v]) => v)).toString(); return q ? '?' + q : ''; };
  // assignable users: active ones, plus the current assignee even if since deactivated
  const assignable = (users, keepId) => users.filter((u) => u.active || u.id === keepId);

  function link(path, text, cls) {
    return h('a', { href: path, class: cls, onclick: (e) => { e.preventDefault(); go(path); } }, text);
  }

  const AVATAR_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#ef4444'];
  function avatar(name, size) {
    if (!name) return h('span', { class: `avatar none ${size || ''}`, title: 'Unassigned' }, '?');
    const initials = name.trim().split(/\s+/).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
    let sum = 0; for (const c of name) sum += c.charCodeAt(0);
    return h('span', { class: `avatar ${size || ''}`, style: `background:${AVATAR_COLORS[sum % AVATAR_COLORS.length]}`, title: name }, initials);
  }
  const statusLabel = (s) => (STATUSES.find(([v]) => v === s) || [s, s])[1];
  const statusBadge = (s) => h('span', { class: `badge st-${s}` }, statusLabel(s));
  const labelChips = (labels) => (labels && labels.length ? h('div', { class: 'lbls' }, labels.map((l) => h('span', { class: 'lbl' }, l))) : null);
  const logoEl = () => h('span', { class: 'logo' }, config.logo ? h('img', { src: config.logo, alt: '' }) : '✶');

  // ---------- theme + branding ----------
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    localStorage.setItem('theme', t);
  }
  applyTheme(localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const isDark = () => document.documentElement.dataset.theme === 'dark';

  // ---------- image paste / drop / pick ----------
  const onlyImages = (files) => [...files].filter((f) => IMAGE_TYPES.includes(f.type));
  function listenForPaste(onFiles) {
    const fn = (e) => {
      const files = onlyImages((e.clipboardData && e.clipboardData.files) || []);
      if (files.length) { e.preventDefault(); onFiles(files); }
    };
    document.addEventListener('paste', fn);
    cleanup = () => document.removeEventListener('paste', fn);
  }
  function dropzone(onFiles, ...extra) {
    const input = h('input', { type: 'file', multiple: true, accept: IMAGE_TYPES.join(','), onchange: (e) => { onFiles(onlyImages(e.target.files)); e.target.value = ''; } });
    const zone = h('div', { class: 'dropzone',
      ondragover: (e) => { e.preventDefault(); zone.classList.add('over'); },
      ondragleave: () => zone.classList.remove('over'),
      ondrop: (e) => { e.preventDefault(); zone.classList.remove('over'); onFiles(onlyImages(e.dataTransfer.files)); } },
      ...extra, input, h('div', { class: 'hint' }, 'Drag images here, choose files, or paste a screenshot (Ctrl+V). PNG, JPEG, GIF or WebP, max 5 MB each.'));
    return zone;
  }
  async function uploadFiles(bugId, files) {
    for (const file of files) { const fd = new FormData(); fd.append('file', file); await api(`/bugs/${bugId}/attachments`, { method: 'POST', body: fd }); }
  }

  function shell(...content) {
    const path = location.pathname;
    const nav = (to, text, active) => link(to, text, active ? 'active' : '');
    const bar = h('header', { class: 'top' },
      h('a', { href: '/', class: 'brand', onclick: (e) => { e.preventDefault(); go('/'); } }, logoEl(), config.name),
      nav('/', 'Board', path === '/' || /^\/bugs\//.test(path)),
      nav('/list', 'List', path === '/list'),
      nav('/dashboard', 'Dashboard', path === '/dashboard'),
      nav('/new', 'New bug', path === '/new'),
      me && me.role === 'admin' ? nav('/admin', 'Admin', path === '/admin') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'iconbtn', title: 'Switch light/dark theme', onclick: (e) => { applyTheme(isDark() ? 'light' : 'dark'); e.currentTarget.textContent = isDark() ? '☀' : '☾'; } }, isDark() ? '☀' : '☾'),
      me ? h('a', { href: '/account', class: 'userchip', title: 'Account and password', onclick: (e) => { e.preventDefault(); go('/account'); } },
        avatar(me.name), h('div', {}, h('div', { class: 'name' }, me.name), h('div', { class: 'role' }, me.role))) : null,
      h('button', { onclick: async () => { await api('/logout', { method: 'POST' }).catch(() => {}); me = null; go('/login'); } }, 'Sign out'));
    root.replaceChildren(bar, h('main', {}, ...content));
  }

  // ---------- login ----------
  function loginView() {
    const err = h('div', { class: 'error' });
    const email = h('input', { type: 'email', required: true, autocomplete: 'username', placeholder: 'you@company.com' });
    const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password', placeholder: 'Your password' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      try { me = await api('/login', { method: 'POST', body: { email: email.value, password: pass.value } }); go('/'); }
      catch (x) { err.textContent = x.message; }
    } },
      h('h2', {}, 'Welcome back'), h('p', { class: 'sub' }, `Sign in to ${config.name}`),
      h('label', {}, 'Email'), email, h('label', {}, 'Password'), pass, err,
      h('button', { class: 'primary', type: 'submit' }, 'Sign in'));
    root.replaceChildren(h('div', { class: 'auth' },
      h('div', { class: 'hero' },
        logoEl(),
        h('h1', {}, 'Track bugs.', h('br'), 'Ship with confidence.'),
        h('p', {}, 'One shared place to report, prioritise and resolve issues with your whole dev team.'),
        h('ul', {}, h('li', {}, 'Kanban board with drag and drop'), h('li', {}, 'Assign, comment and attach screenshots'), h('li', {}, 'Share any bug with a single link'))),
      h('div', { class: 'formside' }, form)));
  }

  // ---------- shared filter bar (board + list) ----------
  function filterBar(projects, users, labels) {
    const setF = (k) => (e) => { boardFilters[k] = e.target.value; render(); };
    const mine = boardFilters.assignee === String(me.id);
    return h('div', { class: 'filters' },
      h('select', { onchange: setF('project') }, opt('', 'All projects'), projects.map((p) => opt(p.id, `${p.key} - ${p.name}`, String(p.id) === boardFilters.project))),
      h('select', { onchange: setF('severity') }, opt('', 'Any severity'), SEVERITIES.map((s) => opt(s, s, s === boardFilters.severity))),
      h('select', { onchange: setF('assignee') }, opt('', 'Any assignee'), opt('none', 'Unassigned', boardFilters.assignee === 'none'), users.filter((u) => u.active).map((u) => opt(u.id, u.name, String(u.id) === boardFilters.assignee))),
      h('select', { onchange: setF('label') }, opt('', 'Any label'), labels.map((l) => opt(l, l, l === boardFilters.label))),
      h('button', { class: `toggle ${mine ? 'on' : ''}`, onclick: () => { boardFilters.assignee = mine ? '' : String(me.id); render(); } }, 'Assigned to me'),
      h('input', { class: 'grow', type: 'search', placeholder: 'Search title or description', value: boardFilters.q,
        onkeydown: (e) => { if (e.key === 'Enter') { boardFilters.q = e.target.value; render(); } } }),
      h('button', { onclick: () => { boardFilters = emptyFilters(); render(); } }, 'Clear'));
  }

  // ---------- board ----------
  async function boardView() {
    const [projects, users, labels] = await Promise.all([api('/projects'), api('/users'), api('/labels')]);
    const bugs = await api('/bugs' + qsOf(boardFilters));

    const cols = STATUSES.map(([status, label]) => {
      const mine = bugs.filter((b) => b.status === status);
      const cards = h('div', { class: 'cards', 'data-status': status }, mine.map(cardEl));
      return h('div', { class: 'col', 'data-status': status, style: `border-top-color:var(--st-${status})` }, h('h3', {}, label, h('span', { class: 'count' }, mine.length)), cards);
    });
    shell(
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'Board'), h('div', { class: 'sub' }, `${bugs.length} bug${bugs.length === 1 ? '' : 's'} shown`)),
        link('/new', '+ New bug', 'btn primary')),
      filterBar(projects, users, labels), h('div', { class: 'board' }, cols));

    document.querySelectorAll('.cards').forEach((el) => new Sortable(el, {
      group: 'bugs', animation: 120, scroll: true, bubbleScroll: true, scrollSensitivity: 120, scrollSpeed: 18,
      onEnd: async (evt) => {
        const id = evt.item.dataset.id, status = evt.to.dataset.status;
        if (evt.from === evt.to) return;
        try { await api('/bugs/' + id, { method: 'PATCH', body: { status } }); render(); }
        catch (x) { alert(x.message); render(); }
      },
    }));
  }

  function cardEl(b) {
    return h('div', { class: `card sev-${b.severity}`, 'data-id': b.id, onclick: () => go('/bugs/' + b.id) },
      h('div', { class: 'title' }, b.title),
      labelChips(b.labels),
      h('div', { class: 'meta' },
        h('span', { class: 'left' }, bugKey(b), h('span', { class: 'chip' }, b.priority), h('span', { class: `badge sev-${b.severity}` }, b.severity)),
        avatar(b.assignee_name, 'sm')));
  }

  // ---------- list (bulk actions + CSV export) ----------
  async function listView() {
    const [projects, users, labels] = await Promise.all([api('/projects'), api('/users'), api('/labels')]);
    const bugs = await api('/bugs' + qsOf(boardFilters));
    const selected = new Set();
    const err = h('div', { class: 'error' });

    const count = h('span', { class: 'count' });
    const bulkStatus = h('select', {}, opt('', 'Set status...'), STATUSES.map(([v, l]) => opt(v, l)));
    const bulkAssignee = h('select', {}, opt('', 'Set assignee...'), opt('none', 'Unassigned'), users.filter((u) => u.active).map((u) => opt(u.id, u.name)));
    const bar = h('div', { class: 'bulkbar', hidden: true }, count, bulkStatus, bulkAssignee,
      h('button', { class: 'primary', onclick: async () => {
        const body = { ids: [...selected] };
        if (bulkStatus.value) body.status = bulkStatus.value;
        if (bulkAssignee.value) body.assignee_id = bulkAssignee.value === 'none' ? null : Number(bulkAssignee.value);
        if (Object.keys(body).length === 1) { err.textContent = 'Choose a status and/or an assignee first'; return; }
        try { await api('/bugs/bulk', { method: 'POST', body }); render(); } catch (x) { err.textContent = x.message; }
      } }, 'Apply to selected'));

    const boxes = [];
    const all = h('input', { type: 'checkbox', title: 'Select all', onchange: (e) => { boxes.forEach((b) => { b.checked = e.target.checked; b.dispatchEvent(new Event('change')); }); } });
    const refresh = () => { count.textContent = `${selected.size} selected`; bar.hidden = selected.size === 0; err.textContent = ''; };

    const rows = bugs.map((b) => {
      const box = h('input', { type: 'checkbox', onchange: (e) => { e.target.checked ? selected.add(b.id) : selected.delete(b.id); refresh(); } });
      boxes.push(box);
      return h('tr', {}, h('td', {}, box), h('td', {}, link('/bugs/' + b.id, bugKey(b))),
        h('td', { class: 't' }, b.title, labelChips(b.labels)),
        h('td', {}, statusBadge(b.status)), h('td', {}, h('span', { class: `badge sev-${b.severity}` }, b.severity)), h('td', {}, b.priority),
        h('td', {}, h('span', { class: 'side-row' }, avatar(b.assignee_name, 'sm'), b.assignee_name || 'Unassigned')), h('td', {}, fmt(b.updated_at)));
    });

    shell(
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'List'), h('div', { class: 'sub' }, `${bugs.length} bug${bugs.length === 1 ? '' : 's'} shown`)),
        h('div', { class: 'head-actions' },
          h('a', { class: 'btn', href: '/api/bugs.csv' + qsOf(boardFilters), download: 'bugs.csv' }, 'Export CSV'),
          link('/new', '+ New bug', 'btn primary'))),
      filterBar(projects, users, labels), bar, err,
      h('div', { class: 'panel tablewrap' }, h('table', { class: 'list' },
        h('tr', {}, h('th', {}, all), h('th', {}, 'Key'), h('th', {}, 'Title'), h('th', {}, 'Status'), h('th', {}, 'Severity'), h('th', {}, 'Priority'), h('th', {}, 'Assignee'), h('th', {}, 'Updated')),
        rows.length ? rows : h('tr', {}, h('td', { colspan: 8, class: 'sub' }, 'No bugs match these filters.')))));
  }

  // ---------- dashboard ----------
  async function dashboardView() {
    const [projects, st] = await Promise.all([api('/projects'), api('/stats' + qsOf({ project: boardFilters.project }))]);
    const num = (arr, key, val) => (arr.find((r) => r[key] === val) || {}).count || 0;
    const total = st.byStatus.reduce((a, r) => a + r.count, 0);
    const done = num(st.byStatus, 'status', 'done');
    const tile = (n, l, status) => h('div', { class: 'stat', style: `border-top-color:var(--st-${status})` }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, l));
    const bars = (rows, color) => {
      const max = Math.max(1, ...rows.map((r) => r.count));
      return h('div', { class: 'bars' }, rows.length ? rows.map((r) => h('div', { class: 'barrow' },
        h('div', { class: 'name', title: r.name }, r.name),
        h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${(r.count / max) * 100}%;background:${color(r)}` })),
        h('div', { class: 'num' }, r.count))) : h('div', { class: 'sub' }, 'Nothing here yet.'));
    };
    const sevRows = SEVERITIES.slice().reverse().map((s) => ({ name: s, count: num(st.bySeverity, 'severity', s) }));
    const projects2 = {};
    st.byProject.forEach((r) => { (projects2[r.key] = projects2[r.key] || { name: `${r.key}`, title: r.name, by: {} }).by[r.status] = r.count; });
    const projRows = Object.values(projects2);
    const projMax = Math.max(1, ...projRows.map((p) => Object.values(p.by).reduce((a, b) => a + b, 0)));
    const projBars = h('div', { class: 'bars' }, projRows.length ? projRows.map((p) => {
      const sum = Object.values(p.by).reduce((a, b) => a + b, 0);
      return h('div', { class: 'barrow' }, h('div', { class: 'name', title: p.title }, p.name),
        h('div', { class: 'track' }, STATUSES.map(([s]) => (p.by[s] ? h('div', { class: 'fill', title: `${statusLabel(s)}: ${p.by[s]}`, style: `width:${(p.by[s] / projMax) * 100}%;background:var(--st-${s})` }) : null))),
        h('div', { class: 'num' }, sum));
    }) : h('div', { class: 'sub' }, 'Nothing here yet.'));
    const dmax = Math.max(1, ...st.days.flatMap((d) => [d.created, d.resolved]));
    const trend = h('div', { class: 'trend' }, st.days.map((d) => h('div', { class: 'day', title: `${d.day}: ${d.created} created, ${d.resolved} done` },
      h('div', { class: 'pair' }, h('div', { style: `height:${(d.created / dmax) * 100}%;background:var(--st-in_review)` }), h('div', { style: `height:${(d.resolved / dmax) * 100}%;background:var(--st-done)` })),
      h('div', { class: 'd' }, d.day.slice(8)))));

    shell(
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Dashboard'), h('div', { class: 'sub' }, 'Active means any status except Done')),
        h('select', { style: 'width:auto', onchange: (e) => { boardFilters.project = e.target.value; render(); } }, opt('', 'All projects'), projects.map((p) => opt(p.id, `${p.key} - ${p.name}`, String(p.id) === boardFilters.project)))),
      h('div', { class: 'stats' }, tile(total, 'Total bugs', 'todo'), tile(total - done, 'Active (not done)', 'in_progress'),
        tile(num(st.byStatus, 'status', 'blocked'), 'Blocked', 'blocked'), tile(done, 'Done', 'done')),
      h('div', { class: 'grid2' },
        h('div', { class: 'panel' }, h('h2', {}, 'Active bugs by severity'), bars(sevRows, (r) => `var(--sev-${r.name})`)),
        h('div', { class: 'panel' }, h('h2', {}, 'Active bugs by assignee'), bars(st.byAssignee, () => 'var(--primary)'))),
      h('div', { class: 'panel' }, h('h2', {}, 'Bugs by project'), projBars,
        h('div', { class: 'legend', style: 'margin-top:12px' }, STATUSES.map(([s, l]) => h('span', {}, h('i', { style: `background:var(--st-${s})` }), l)))),
      h('div', { class: 'panel' }, h('h2', {}, 'Created vs done, last 14 days'), trend,
        h('div', { class: 'legend', style: 'margin-top:10px' }, h('span', {}, h('i', { style: 'background:var(--st-in_review)' }), 'Created'), h('span', {}, h('i', { style: 'background:var(--st-done)' }), 'Moved to Done'))));
  }

  // ---------- new bug ----------
  async function newBugView() {
    const [projects, users] = await Promise.all([api('/projects'), api('/users')]);
    if (!projects.length) {
      return shell(h('div', { class: 'panel' }, me.role === 'admin'
        ? ['No projects yet. ', link('/admin', 'Create one in Admin'), '.']
        : 'No projects yet. Ask an admin to create one.'));
    }
    const err = h('div', { class: 'error' });
    const pending = [];
    const pendingBox = h('div', { class: 'pending' });
    const drawPending = () => pendingBox.replaceChildren(...pending.map((file, i) => h('div', { class: 'p' },
      h('img', { src: URL.createObjectURL(file), alt: file.name }), h('button', { type: 'button', title: 'Remove', onclick: () => { pending.splice(i, 1); drawPending(); } }, '×'))));
    const addFiles = (files) => { pending.push(...files); drawPending(); };
    listenForPaste(addFiles);

    const f = {
      project: h('select', {}, projects.map((p) => opt(p.id, `${p.key} - ${p.name}`, String(p.id) === boardFilters.project))),
      title: h('input', { maxlength: 200, required: true }),
      description: h('textarea', {}),
      steps: h('textarea', {}),
      severity: h('select', {}, SEVERITIES.map((s) => opt(s, s, s === 'medium'))),
      priority: h('select', {}, PRIORITIES.map((p) => opt(p, p, p === 'P3'))),
      assignee: h('select', {}, opt('', 'Unassigned'), users.filter((u) => u.active).map((u) => opt(u.id, u.name))),
      labels: h('input', { placeholder: 'e.g. ui, payments, regression' }),
    };
    const form = h('form', { class: 'panel new', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      try {
        const bug = await api('/bugs', { method: 'POST', body: {
          project_id: Number(f.project.value), title: f.title.value, description: f.description.value,
          steps_to_reproduce: f.steps.value, severity: f.severity.value, priority: f.priority.value,
          assignee_id: f.assignee.value ? Number(f.assignee.value) : null, labels: f.labels.value } });
        try { await uploadFiles(bug.id, pending); } catch (x) { alert('Bug created, but a screenshot failed: ' + x.message); }
        go('/bugs/' + bug.id);
      } catch (x) { err.textContent = x.message; }
    } },
      h('h2', {}, 'New bug'),
      h('label', {}, 'Project'), f.project, h('label', {}, 'Title'), f.title,
      h('label', {}, 'Description'), f.description, h('label', {}, 'Steps to reproduce'), f.steps,
      h('div', { class: 'grid2' }, h('div', {}, h('label', {}, 'Severity'), f.severity), h('div', {}, h('label', {}, 'Priority'), f.priority)),
      h('label', {}, 'Assignee'), f.assignee,
      h('label', {}, 'Labels (comma separated)'), f.labels,
      h('label', {}, 'Screenshots (optional)'), dropzone(addFiles, pendingBox), err,
      h('div', { class: 'row', style: 'margin-top:14px' }, h('button', { class: 'primary', type: 'submit' }, 'Create bug'), link('/', 'Cancel', 'btn')));
    shell(form);
  }

  // ---------- bug detail ----------
  function describeActivity(a) {
    const f = a.field;
    if (a.action === 'created') return 'created this bug';
    if (a.action === 'commented') return 'added a comment';
    if (a.action === 'attached') return `attached a screenshot (${a.new_value})`;
    if (f === 'description') return 'edited the description';
    if (f === 'steps_to_reproduce') return 'edited the steps to reproduce';
    if (f === 'status') return `changed status from ${statusLabel(a.old_value)} to ${statusLabel(a.new_value)}`;
    return `changed ${f} from "${a.old_value}" to "${a.new_value}"`;
  }

  async function bugView(id) {
    const [bug, users] = await Promise.all([api('/bugs/' + id), api('/users')]);
    const err = h('div', { class: 'error' });
    const patch = async (body) => {
      try { await api('/bugs/' + id, { method: 'PATCH', body }); render(); } catch (x) { err.textContent = x.message; }
    };
    const sel = (label, key, options, cur) => h('div', {}, h('label', {}, label),
      h('select', { onchange: (e) => patch({ [key]: e.target.value === '' && key === 'assignee_id' ? null : e.target.value }) }, options.map(([v, l]) => opt(v, l, String(v) === String(cur ?? '')))));

    const title = h('input', { value: bug.title, maxlength: 200 });
    const desc = h('textarea', {}, bug.description);
    const steps = h('textarea', {}, bug.steps_to_reproduce);
    const labels = h('input', { value: bug.labels.join(', '), placeholder: 'e.g. ui, payments' });
    const comment = h('textarea', { placeholder: 'Write a comment' });

    const addFiles = async (files) => {
      if (!files.length) return;
      try { await uploadFiles(id, files); render(); } catch (x) { err.textContent = x.message; }
    };
    listenForPaste(addFiles);
    const thumbs = h('div', { class: 'thumbs' }, bug.attachments.map((a) =>
      h('a', { href: '/api/attachments/' + a.id, target: '_blank', rel: 'noopener' }, h('img', { src: '/api/attachments/' + a.id, alt: a.filename, title: a.filename }))));

    const commentEl = (c) => {
      const canEdit = c.author_id === me.id || me.role === 'admin';
      const text = h('div', { class: 'pre' }, c.body);
      const box = h('div', { class: 'body' });
      const act = (label, fn) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); fn(); } }, label);
      const head = h('div', {}, h('span', { class: 'who' }, c.author_name), h('span', { class: 'when' }, fmt(c.created_at)),
        c.edited_at ? h('span', { class: 'edited' }, '(edited)') : null,
        canEdit ? h('span', { class: 'actions' },
          act('Edit', () => {
            const ta = h('textarea', {}, c.body);
            box.replaceChildren(head, ta, h('div', { class: 'row' },
              h('button', { class: 'primary', onclick: async () => { try { await api('/comments/' + c.id, { method: 'PATCH', body: { body: ta.value } }); render(); } catch (x) { err.textContent = x.message; } } }, 'Save'),
              h('button', { onclick: () => box.replaceChildren(head, text) }, 'Cancel')));
          }),
          act('Delete', async () => { if (confirm('Delete this comment?')) { try { await api('/comments/' + c.id, { method: 'DELETE' }); render(); } catch (x) { err.textContent = x.message; } } })) : null);
      box.replaceChildren(head, text);
      return h('div', { class: 'comment' }, avatar(c.author_name), box);
    };

    const main = h('div', { class: 'panel' },
      h('div', { class: 'crumb' }, link('/', 'Board'), h('span', {}, '/'), h('span', {}, bugKey(bug)), statusBadge(bug.status)),
      h('label', {}, 'Title'), title,
      h('label', {}, 'Description'), desc,
      h('label', {}, 'Steps to reproduce'), steps,
      h('label', {}, 'Labels (comma separated)'), labels,
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'primary', onclick: () => patch({ title: title.value, description: desc.value, steps_to_reproduce: steps.value, labels: labels.value }) }, 'Save changes')),
      h('label', {}, 'Screenshots'), thumbs, dropzone(addFiles), err,
      h('h3', {}, `Comments (${bug.comments.length})`),
      bug.comments.map(commentEl),
      h('div', { style: 'margin-top:10px' }, comment,
        h('button', { class: 'primary', style: 'margin-top:8px', onclick: async () => {
          if (!comment.value.trim()) return;
          try { await api(`/bugs/${id}/comments`, { method: 'POST', body: { body: comment.value } }); render(); } catch (x) { err.textContent = x.message; }
        } }, 'Add comment')),
      h('h3', {}, 'Activity'),
      h('ul', { class: 'activity' }, bug.activity.map((a) => h('li', {}, h('span', { class: 'when' }, fmt(a.created_at)), h('b', {}, a.user_name || 'Someone'), ' ', describeActivity(a)))));

    const side = h('div', { class: 'panel' },
      h('span', { class: `badge sev-${bug.severity}` }, bug.severity),
      sel('Status', 'status', STATUSES, bug.status),
      sel('Severity', 'severity', SEVERITIES.map((s) => [s, s]), bug.severity),
      sel('Priority', 'priority', PRIORITIES.map((p) => [p, p]), bug.priority),
      sel('Assignee', 'assignee_id', [['', 'Unassigned'], ...assignable(users, bug.assignee_id).map((u) => [u.id, u.name])], bug.assignee_id),
      h('label', {}, 'Reporter'), h('div', { class: 'side-row' }, avatar(bug.reporter_name, 'sm'), bug.reporter_name),
      h('label', {}, 'Created'), h('div', {}, fmt(bug.created_at)),
      h('label', {}, 'Updated'), h('div', {}, fmt(bug.updated_at)),
      h('label', {}, 'Share'),
      h('div', { class: 'sharebtns' },
        h('button', { onclick: async (e) => { await navigator.clipboard.writeText(location.href); e.target.textContent = 'Link copied'; } }, 'Copy link'),
        h('button', { onclick: async (e) => {
          const md = `**${bugKey(bug)}: ${bug.title}**\nSeverity: ${bug.severity} | Priority: ${bug.priority} | Status: ${statusLabel(bug.status)}${bug.labels.length ? `\nLabels: ${bug.labels.join(', ')}` : ''}\n\n${bug.description}\n\nSteps to reproduce:\n${bug.steps_to_reproduce}\n\n${location.href}`;
          await navigator.clipboard.writeText(md); e.target.textContent = 'Markdown copied';
        } }, 'Copy as Markdown')),
      me.role === 'admin' ? h('div', { style: 'margin-top:14px' }, h('button', { class: 'danger', onclick: async () => {
        if (confirm('Delete this bug permanently?')) { await api('/bugs/' + id, { method: 'DELETE' }); go('/'); }
      } }, 'Delete bug')) : null);

    shell(h('div', { class: 'detail' }, main, side));
  }

  // ---------- account ----------
  function accountView() {
    const msg = h('div', { class: 'error' });
    const cur = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
    const next = h('input', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' });
    const again = h('input', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault(); msg.className = 'error'; msg.textContent = '';
      if (next.value !== again.value) { msg.textContent = 'New passwords do not match'; return; }
      try {
        await api('/me/password', { method: 'POST', body: { current_password: cur.value, new_password: next.value } });
        cur.value = next.value = again.value = '';
        msg.className = 'success'; msg.textContent = 'Password updated. Your other sessions were signed out.';
      } catch (x) { msg.textContent = x.message; }
    } },
      h('label', {}, 'Current password'), cur,
      h('label', {}, 'New password (min 8 characters)'), next,
      h('label', {}, 'Confirm new password'), again, msg,
      h('button', { class: 'primary', type: 'submit' }, 'Update password'));
    shell(h('div', { class: 'page-head' }, h('h1', {}, 'Account')),
      h('div', { class: 'panel new' },
        h('div', { class: 'side-row' }, avatar(me.name), h('div', {}, h('div', { style: 'font-weight:600' }, me.name), h('div', { class: 'sub' }, `${me.email} · ${me.role}`))),
        h('h3', {}, 'Change password'), form));
  }

  // ---------- admin ----------
  async function adminView() {
    if (me.role !== 'admin') return go('/');
    const [users, projects, bk] = await Promise.all([api('/users'), api('/projects'), api('/admin/backups')]);
    const uErr = h('div', { class: 'error' }), pErr = h('div', { class: 'error' });
    const u = { name: h('input', { required: true }), email: h('input', { type: 'email', required: true }),
      pw: h('input', { type: 'password', minlength: 8, required: true, autocomplete: 'new-password' }),
      role: h('select', {}, opt('member', 'member'), opt('admin', 'admin')) };
    const p = { name: h('input', { required: true }), key: h('input', { required: true, maxlength: 10, placeholder: 'e.g. PBF' }) };
    const patchUser = async (x, body) => { try { await api('/users/' + x.id, { method: 'PATCH', body }); render(); } catch (e) { alert(e.message); } };

    shell(h('div', { class: 'grid2' },
      h('div', {},
        h('div', { class: 'panel' }, h('h2', {}, 'Team members'),
          h('table', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Role'), h('th', {}, ''), h('th', {}, '')),
            users.map((x) => h('tr', { class: x.active ? '' : 'inactive' }, h('td', {}, x.name), h('td', {}, x.email),
              h('td', {}, x.role, ' ', x.active ? null : h('span', { class: 'pill off' }, 'deactivated')),
              h('td', {}, h('div', { class: 'cellbtns' },
                h('button', { onclick: async () => {
                  const pw = prompt(`New password for ${x.name} (min 8 characters). Share it with them securely.`);
                  if (pw === null) return;
                  try { await api(`/users/${x.id}/password`, { method: 'POST', body: { new_password: pw } }); alert(`Password updated for ${x.name}.`); }
                  catch (err) { alert(err.message); }
                } }, 'Reset password'))),
              h('td', {}, x.id === me.id ? h('span', { class: 'sub' }, 'you') : h('div', { class: 'cellbtns' },
                h('button', { onclick: () => patchUser(x, { role: x.role === 'admin' ? 'member' : 'admin' }) }, x.role === 'admin' ? 'Make member' : 'Make admin'),
                h('button', { class: x.active ? 'danger' : '', onclick: () => {
                  if (!x.active || confirm(`Deactivate ${x.name}? They are signed out now and cannot sign in. Their bugs and comments stay.`)) patchUser(x, { active: !x.active });
                } }, x.active ? 'Deactivate' : 'Reactivate')))))),
          h('h3', {}, 'Add a user'),
          h('form', { onsubmit: async (e) => { e.preventDefault(); uErr.textContent = '';
            try { await api('/users', { method: 'POST', body: { name: u.name.value, email: u.email.value, password: u.pw.value, role: u.role.value } }); render(); }
            catch (x) { uErr.textContent = x.message; } } },
            h('label', {}, 'Name'), u.name, h('label', {}, 'Email'), u.email, h('label', {}, 'Temporary password (min 8)'), u.pw, h('label', {}, 'Role'), u.role, uErr,
            h('button', { class: 'primary', type: 'submit' }, 'Add user'))),
        h('div', { class: 'panel' }, h('h2', {}, 'Database backups'),
          h('p', { class: 'sub' }, bk.keep > 0 ? `A snapshot is taken automatically about once a day; the newest ${bk.keep} are kept on the server.` : 'Automatic backups are turned off (BACKUP_KEEP=0).',
            ' Screenshots are stored separately in the uploads folder, so also snapshot or copy the whole data disk.'),
          h('a', { class: 'btn primary', href: '/api/admin/backup', download: '' }, 'Download backup now'),
          bk.backups.length ? h('table', { style: 'margin-top:12px' }, h('tr', {}, h('th', {}, 'File'), h('th', {}, 'Created'), h('th', {}, 'Size')),
            bk.backups.map((b) => h('tr', {}, h('td', {}, b.name), h('td', {}, new Date(b.created).toLocaleString()), h('td', {}, `${Math.max(1, Math.round(b.size / 1024))} KB`)))) : null)),
      h('div', { class: 'panel' }, h('h2', {}, 'Projects'),
        h('table', {}, h('tr', {}, h('th', {}, 'Key'), h('th', {}, 'Name')), projects.map((x) => h('tr', {}, h('td', {}, x.key), h('td', {}, x.name)))),
        h('h3', {}, 'Add a project'),
        h('form', { onsubmit: async (e) => { e.preventDefault(); pErr.textContent = '';
          try { await api('/projects', { method: 'POST', body: { name: p.name.value, key: p.key.value } }); render(); }
          catch (x) { pErr.textContent = x.message; } } },
          h('label', {}, 'Name'), p.name, h('label', {}, 'Key (2-10 letters/digits)'), p.key, pErr,
          h('button', { class: 'primary', type: 'submit' }, 'Add project')))));
  }

  // ---------- router ----------
  async function render() {
    if (cleanup) { cleanup(); cleanup = null; }
    try {
      if (!me) { try { me = await api('/me'); } catch { me = null; } }
      const path = location.pathname;
      if (!me) { if (path !== '/login') history.replaceState({}, '', '/login'); return loginView(); }
      if (path === '/login') return go('/');
      if (path === '/new') return await newBugView();
      if (path === '/list') return await listView();
      if (path === '/dashboard') return await dashboardView();
      if (path === '/account') return accountView();
      if (path === '/admin') return await adminView();
      const m = path.match(/^\/bugs\/(\d+)$/);
      if (m) return await bugView(m[1]);
      return await boardView();
    } catch (x) {
      if (x.message !== 'Not signed in') root.replaceChildren(h('main', {}, h('div', { class: 'panel error' }, x.message)));
    }
  }
  window.addEventListener('popstate', render);

  (async () => {
    try {
      config = await api('/config');
      document.title = config.name;
      if (config.color) document.documentElement.style.setProperty('--primary', config.color);
    } catch { /* defaults are fine */ }
    render();
  })();
})();
