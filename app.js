/* app.js — unified Job Offers interface.
 * Dependency-free by design: no CDN scripts may run on this page,
 * because any script here could read the stored passphrase.
 * Data comes only from the passphrase-gated Apps Script endpoint.
 */
(function () {
  'use strict';

  var ENDPOINT = 'https://script.google.com/macros/s/AKfycbysiTd8MU5cb7a_N9UShfCTYNY8WvDzPwQHkVOaz6mXf-y2oxBCvTnfv3wL8NhlQb7q/exec';
  var TOKEN_KEY = 'jobOffersPassphrase';
  var CACHE_KEY = 'jobOffersCacheV1';
  var API_TIMEOUT_MS = 30000;   // Apps Script cold starts can be slow
  var LIST_ATTEMPTS = 3;        // list is idempotent, safe to retry
  var REFRESH_LABEL = '↻ Refresh from sheet';
  var TABS = [
    { key: 'all', label: 'All' },
    { key: 'Unity roles', label: 'Unity' },
    { key: 'Morocco — Unity', label: 'Morocco — Unity' },
    { key: '.NET & C# roles', label: '.NET & C#' },
    { key: 'Morocco — .NET & C#', label: 'Morocco — .NET & C#' },
    { key: 'applied', label: 'Applied' }
  ];
  var FIT_RANK = { Strong: 0, Good: 1, Possible: 2, Stretch: 3 };

  /* Effective fit (display rule only — the sheet's stored Fit is
   * never changed): profile/requirements fit still decides the
   * stored rating, and nothing is ever upgraded here. The one cap:
   * an offer that is on-site or hybrid abroad cannot display or
   * count as Strong, even if the profile match is perfect — it
   * shows as Good. Strong is reserved for remote offers and for
   * on-site/hybrid offers in Morocco. */
  function effectiveFit(offer) {
    var fit = offer.fit || '';
    if (fit !== 'Strong') return fit;
    var country = String(offer.country || '').trim().toLowerCase();
    var workplace = String(offer.workplace || '').toLowerCase();
    var tab = String(offer.tab || '');
    if (country === 'morocco' || tab.indexOf('Morocco') === 0 ||
        workplace.indexOf('morocco') !== -1) {
      return 'Strong'; // Morocco-based: no cap
    }
    var hybrid = /\bhybrid\b/.test(workplace);
    var onsite = /on-?site|in-?person|in[ -]office|on[ -]premises?/.test(workplace);
    var remote = /\bremote\b|work from (home|anywhere)|fully remote/.test(workplace) ||
      country.indexOf('remote') === 0;
    // Hybrid abroad always caps (office days abroad are required).
    // On-site abroad caps unless remote is offered as a real
    // alternative ("remote or <office>"); "remote work if required"
    // alongside an on-site base still caps.
    var remoteAlternative =
      /remote[^.;]*\bor\b|\bor\b[^.;]*remote|remote option|remote-first/.test(workplace);
    if (hybrid) return 'Good';
    if (onsite && !remoteAlternative) return 'Good';
    if (!remote && country && country.indexOf('remote') !== 0) {
      // A named country abroad with no remote mention at all:
      // the role is based there, so it caps like on-site abroad.
      return 'Good';
    }
    return 'Strong';
  }
  var PEOPLE = [
    { key: 'oknaa', name: 'Oknaa', fullName: 'Mohammad Laadidaoui',
      field: 'appliedOknaa', letter: 'letterOknaa' },
    { key: 'khaoula', name: 'Khaoula', fullName: 'Khaoula Ait Mouddar',
      field: 'appliedKhaoula', letter: 'letterKhaoula' }
  ];

  var state = {
    token: null, offers: [], profiles: null, tab: 'all',
    search: '', fit: '', country: '', applied: '', sort: 'newest',
    expandedId: null, letterExpanded: {}, saving: {}, retry: {},
    lastLoaded: 0, loading: false, loadError: null,
    loadPromise: null, profilesPromise: null
  };

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ['gate', 'gate-form', 'gate-input', 'gate-error', 'gate-submit', 'app',
   'stats', 'last-loaded', 'notice', 'tabs', 'search', 'filter-fit',
   'filter-country', 'filter-applied', 'sort', 'status', 'cards', 'empty',
   'empty-text', 'retry', 'refresh', 'lock', 'modal-backdrop', 'modal-body',
   'modal-error', 'modal-cancel', 'modal-confirm', 'toast']
    .forEach(function (id) { els[id] = $(id); });

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function isHttpUrl(s) { return /^https?:\/\//i.test(String(s || '')); }

  /* ---------- API ---------- */
  function api(payload) {
    payload.token = state.token;
    var controller = typeof AbortController !== 'undefined'
      ? new AbortController() : null;
    var timer = controller ? setTimeout(function () {
      controller.abort();
    }, API_TIMEOUT_MS) : null;
    var opts = {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow', credentials: 'omit', cache: 'no-store'
    };
    if (controller) opts.signal = controller.signal;
    return fetch(ENDPOINT, opts).then(function (res) {
      return res.text().then(function (text) {
        if (!res.ok) {
          var httpErr = new Error('Endpoint returned HTTP ' + res.status);
          httpErr.status = res.status;
          throw httpErr;
        }
        try { return JSON.parse(text); }
        catch (e) {
          // Apps Script sometimes serves an HTML error page with HTTP 200.
          var parseErr = new Error('Endpoint returned a non-JSON response');
          parseErr.retryable = true;
          throw parseErr;
        }
      });
    }).then(function (data) {
      if (timer) clearTimeout(timer);
      return data;
    }, function (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        var timeoutErr = new Error('Request timed out');
        timeoutErr.retryable = true;
        throw timeoutErr;
      }
      throw err;
    });
  }

  function isRetryable(err) {
    if (!err) return false;
    if (err.retryable) return true;
    if (err.status) return err.status >= 500; // 4xx will not fix itself
    return true; // network failure
  }

  // Retry with backoff — only for idempotent reads (the offers list).
  function apiWithRetry(payload, attemptsLeft, delayMs) {
    return api(payload).catch(function (err) {
      if (attemptsLeft <= 1 || !isRetryable(err)) throw err;
      return new Promise(function (resolve) {
        setTimeout(resolve, delayMs);
      }).then(function () {
        return apiWithRetry(payload, attemptsLeft - 1, delayMs * 3);
      });
    });
  }

  /* ---------- last-good cache (this device only) ---------- */
  function saveCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        savedAt: state.lastLoaded || Date.now(),
        offers: state.offers
      }));
    } catch (e) { /* quota / private mode: cache is best-effort */ }
  }
  function readCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.offers) || !parsed.offers.length) {
        return null;
      }
      return parsed;
    } catch (e) { return null; }
  }
  function clearCache() {
    try { localStorage.removeItem(CACHE_KEY); } catch (e) { /* ignore */ }
  }

  function notice(message, isError) {
    els.notice.textContent = message;
    els.notice.hidden = false;
    els.notice.classList.toggle('notice-error', !!isError);
  }
  var toastTimer = null;
  function toast(message, isError) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    els.toast.classList.toggle('toast-error', !!isError);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 3500);
  }

  /* ---------- gate ---------- */
  function showGate(error) {
    els.app.hidden = true;
    els.gate.hidden = false;
    if (error) { els['gate-error'].textContent = error; els['gate-error'].hidden = false; }
    else els['gate-error'].hidden = true;
    els['gate-input'].focus();
  }
  function showApp() { els.gate.hidden = true; els.app.hidden = false; }

  els['gate-form'].addEventListener('submit', function (ev) {
    ev.preventDefault();
    var token = els['gate-input'].value;
    if (!token) { showGate('Enter the passphrase.'); return; }
    els['gate-submit'].disabled = true;
    els['gate-submit'].textContent = 'Checking…';
    state.token = token;
    load(true).then(function (ok) {
      els['gate-submit'].disabled = false;
      els['gate-submit'].textContent = 'Unlock';
      if (ok) {
        try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* private mode */ }
        els['gate-input'].value = '';
        showApp();
      } else {
        state.token = null;
        showGate(state.loadError === 'unauthorized'
          ? 'Wrong passphrase — try again.'
          : 'Could not reach the tracker. Check your connection and try again.');
      }
    });
  });

  els.lock.addEventListener('click', function () {
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
    clearCache();
    state.token = null; state.offers = []; state.profiles = null;
    state.profilesPromise = null; state.lastLoaded = 0;
    state.expandedId = null;
    showGate();
  });

  /* ---------- loading ---------- */
  // Concurrent callers (Refresh click, focus, visibilitychange, boot)
  // all share the one in-flight request instead of racing or no-oping.
  function load(fromGate) {
    if (state.loadPromise) return state.loadPromise;
    state.loading = true;
    state.loadError = null;
    els.refresh.disabled = true;
    els.refresh.textContent = '↻ Refreshing…';
    els.refresh.setAttribute('aria-busy', 'true');
    if (!fromGate) {
      els.status.textContent = state.offers.length
        ? 'Refreshing… showing the last synced offers meanwhile.'
        : 'Loading offers…';
    }
    var promise = apiWithRetry({ action: 'list' }, LIST_ATTEMPTS, 1000)
      .then(function (data) {
        if (!data.ok) {
          state.loadError = data.error || 'error';
          if (data.error === 'unauthorized' && !fromGate) {
            try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
            clearCache();
            state.token = null; state.offers = []; state.lastLoaded = 0;
            showGate('Passphrase no longer accepted — enter it again.');
          }
          return false;
        }
        state.offers = dedupe(data.offers || []);
        state.lastLoaded = Date.now();
        saveCache();
        return true;
      }).catch(function () {
        state.loadError = 'network';
        return false;
      }).then(function (ok) {
        state.loading = false;
        if (state.loadPromise === promise) state.loadPromise = null;
        els.refresh.disabled = false;
        els.refresh.textContent = REFRESH_LABEL;
        els.refresh.removeAttribute('aria-busy');
        els.status.textContent = '';
        if (ok) {
          els.notice.hidden = true;
          renderAll();
          fetchProfilesInBackground();
        } else if (!fromGate && state.loadError !== 'unauthorized') {
          renderLoadError();
        }
        return ok;
      });
    state.loadPromise = promise;
    return promise;
  }

  // CV profiles load after offers are on screen; they must never
  // delay (or blank) the offers list.
  function fetchProfilesInBackground() {
    if (state.profiles || state.profilesPromise) return;
    ensureProfiles().catch(function () { /* CV click retries on demand */ });
  }

  function dedupe(offers) {
    var seen = {}, out = [];
    offers.forEach(function (o) {
      if (!o.title) return;
      o.id = o.id || (o.link ? o.tab + '|' + o.link
                              : o.tab + '|' + o.title + '|' + o.employer);
      if (seen[o.id] !== undefined) out[seen[o.id]] = o;
      else { seen[o.id] = out.length; out.push(o); }
    });
    return out;
  }

  // A failed refresh is never destructive: offers already on screen
  // (fresh or from the last-good cache) stay exactly as they are.
  function renderLoadError() {
    if (state.offers.length) {
      var when = state.lastLoaded
        ? ' synced ' + new Date(state.lastLoaded).toLocaleString()
        : '';
      notice('Could not refresh — showing the offers' + when +
        '. Check your connection, then tap Refresh.', true);
      return;
    }
    els['empty-text'].textContent =
      'Could not load offers. Check your connection, then retry.';
    els.retry.hidden = false;
    els.empty.hidden = false;
    notice('Loading failed — offers not updated.', true);
  }
  els.retry.addEventListener('click', function () { load(false); });
  els.refresh.addEventListener('click', function () {
    load(false).then(function (ok) {
      if (ok) notice('Refreshed — ' + state.offers.length + ' offers tracked.');
    });
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && state.token &&
        Date.now() - state.lastLoaded > 60000) load(false);
  });
  window.addEventListener('focus', function () {
    if (state.token && Date.now() - state.lastLoaded > 60000) load(false);
  });

  /* ---------- filtering / sorting ---------- */
  function tabOffers() {
    if (state.tab === 'all') return state.offers;
    if (state.tab === 'applied') {
      return state.offers.filter(function (o) {
        return o.appliedOknaa || o.appliedKhaoula;
      });
    }
    return state.offers.filter(function (o) { return o.tab === state.tab; });
  }
  function matchesSearch(o) {
    if (!state.search) return true;
    var hay = [o.title, o.employer, o.country, o.workplace, effectiveFit(o), o.whyFit,
               o.contractSalary, o.eligibility, o.contacts]
      .join(' ').toLowerCase();
    return state.search.toLowerCase().split(/\s+/).every(function (w) {
      return hay.indexOf(w) !== -1;
    });
  }
  function matchesApplied(o) {
    switch (state.applied) {
      case 'oknaa': return o.appliedOknaa;
      case 'khaoula': return o.appliedKhaoula;
      case 'both': return o.appliedOknaa && o.appliedKhaoula;
      case 'neither': return !o.appliedOknaa && !o.appliedKhaoula;
      default: return true;
    }
  }
  function visibleOffers() {
    var list = tabOffers().filter(function (o) {
      return matchesSearch(o) && matchesApplied(o) &&
        (!state.fit || effectiveFit(o) === state.fit) &&
        (!state.country || o.country === state.country);
    });
    function dateKey(o) {
      return /^\d{4}-\d{2}-\d{2}$/.test(o.postDate || '') ? o.postDate : '';
    }
    list.sort(function (a, b) {
      if (state.sort === 'fit') {
        var fa = effectiveFit(a), fb = effectiveFit(b);
        var ra = FIT_RANK[fa] !== undefined ? FIT_RANK[fa] : 99;
        var rb = FIT_RANK[fb] !== undefined ? FIT_RANK[fb] : 99;
        if (ra !== rb) return ra - rb;
      }
      var da = dateKey(a), db = dateKey(b);
      if (da && db) return db.localeCompare(da);
      if (da) return -1;
      if (db) return 1;
      return 0;
    });
    return list;
  }

  /* ---------- rendering ---------- */
  function renderAll() {
    renderStats(); renderTabs(); renderFilterOptions(); renderCards();
  }
  function renderStats() {
    var o = state.offers;
    var strongNeither = o.filter(function (x) {
      return effectiveFit(x) === 'Strong' && !x.appliedOknaa && !x.appliedKhaoula;
    }).length;
    var stat = function (n, label) {
      return '<div class="stat"><span class="stat-num">' + n +
        '</span><span class="stat-label">' + label + '</span></div>';
    };
    els.stats.innerHTML =
      stat(o.length, 'offers tracked') +
      stat(o.filter(function (x) { return x.appliedOknaa; }).length,
        'applied — Oknaa') +
      stat(o.filter(function (x) { return x.appliedKhaoula; }).length,
        'applied — Khaoula') +
      stat(strongNeither, 'Strong, neither applied');
    if (state.lastLoaded) {
      els['last-loaded'].textContent =
        'Synced ' + new Date(state.lastLoaded).toLocaleString();
    }
  }
  function renderTabs() {
    els.tabs.innerHTML = TABS.map(function (t) {
      var count = t.key === 'all' ? state.offers.length
        : t.key === 'applied'
          ? state.offers.filter(function (o) {
              return o.appliedOknaa || o.appliedKhaoula; }).length
          : state.offers.filter(function (o) { return o.tab === t.key; }).length;
      return '<button type="button" class="tab" data-tab="' + esc(t.key) +
        '" aria-selected="' + (state.tab === t.key) + '">' + esc(t.label) +
        ' <span class="count">' + count + '</span></button>';
    }).join('');
    els.tabs.querySelectorAll('.tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.tab = btn.getAttribute('data-tab');
        renderTabs(); renderCards();
      });
    });
  }
  function distinctSorted(values, rankFn) {
    var seen = {}, out = [];
    values.forEach(function (v) {
      if (v && !seen[v]) { seen[v] = true; out.push(v); }
    });
    out.sort(rankFn || function (a, b) { return a.localeCompare(b); });
    return out;
  }
  function renderFilterOptions() {
    var fits = distinctSorted(state.offers.map(function (o) { return effectiveFit(o); }),
      function (a, b) {
        var ra = FIT_RANK[a] !== undefined ? FIT_RANK[a] : 99;
        var rb = FIT_RANK[b] !== undefined ? FIT_RANK[b] : 99;
        return ra - rb || a.localeCompare(b);
      });
    var countries = distinctSorted(
      state.offers.map(function (o) { return o.country; }));
    fillSelect(els['filter-fit'], 'Fit: all', fits, state.fit);
    fillSelect(els['filter-country'], 'Country: all', countries, state.country);
  }
  function fillSelect(select, allLabel, values, current) {
    select.innerHTML = '<option value="">' + esc(allLabel) + '</option>' +
      values.map(function (v) {
        return '<option value="' + esc(v) + '"' +
          (v === current ? ' selected' : '') + '>' + esc(v) + '</option>';
      }).join('');
  }

  els.search.addEventListener('input', function () {
    state.search = els.search.value.trim(); renderCards();
  });
  els['filter-fit'].addEventListener('change', function () {
    state.fit = els['filter-fit'].value; renderCards();
  });
  els['filter-country'].addEventListener('change', function () {
    state.country = els['filter-country'].value; renderCards();
  });
  els['filter-applied'].addEventListener('change', function () {
    state.applied = els['filter-applied'].value; renderCards();
  });
  els.sort.addEventListener('change', function () {
    state.sort = els.sort.value; renderCards();
  });

  /* ---------- cards ---------- */
  function toggleButton(offer, person) {
    var applied = !!offer[person.field];
    var key = offer.id + '|' + person.key;
    var saving = !!state.saving[key];
    var retry = !!state.retry[key];
    var label, sub;
    if (saving) { label = 'Saving…'; sub = 'writing to sheet'; }
    else if (retry) { label = '⚠ Retry'; sub = person.name + ' not saved'; }
    else if (state.savedFlash === key) { label = '✓ Saved'; sub = person.name; }
    else if (applied) { label = '✓ ' + person.name; sub = 'applied'; }
    else { label = person.name; sub = 'tap = applied'; }
    return '<button type="button" class="applied-toggle' +
      (retry ? ' retry' : '') + '" data-toggle="' + esc(person.key) +
      '" aria-pressed="' + applied + '"' + (saving ? ' disabled' : '') +
      '><span>' + esc(label) + '</span><span class="sub">' + esc(sub) +
      '</span></button>';
  }

  function infoPanel(title, dotClass, body, wide) {
    if (!body) return '';
    return '<div class="info-panel' + (wide ? ' wide' : '') + '"><h3>' +
      '<span class="dot ' + dotClass + '"></span>' + esc(title) +
      '</h3><div class="body">' + esc(body) + '</div></div>';
  }

  function letterHtml(segments) {
    return (segments || []).map(function (seg) {
      if (seg.url && isHttpUrl(seg.url)) {
        return '<a href="' + esc(seg.url) +
          '" target="_blank" rel="noopener noreferrer">' +
          esc(seg.text) + '</a>';
      }
      return esc(seg.text);
    }).join('');
  }
  function letterPlain(segments) {
    return (segments || []).map(function (s) { return s.text; }).join('');
  }

  function subjectLine(offer, person) {
    return 'Job Application for ' + offer.title + ' - ' + person.fullName;
  }

  function letterPanel(offer, person) {
    var segments = offer[person.letter] || [];
    var plain = letterPlain(segments);
    var key = offer.id + '|' + person.key;
    var expanded = !!state.letterExpanded[key];
    var clamp = plain.length > 600 && !expanded;
    return '<div class="letter letter-' + person.key + '">' +
      '<div class="letter-head"><h3><span class="dot dot-' + person.key +
      '"></span>Cover letter — ' + person.name + '</h3>' +
      (plain.trim()
        ? '<button type="button" class="btn btn-copy" data-copy="' +
          person.key + '">Copy</button>'
        : '') +
      '</div>' +
      '<div class="subject-row"><span class="subject-label">Subject</span>' +
      '<span class="subject-text">' + esc(subjectLine(offer, person)) +
      '</span><button type="button" class="btn btn-copy" ' +
      'data-copy-subject="' + person.key + '">Copy</button></div>' +
      (plain.trim()
        ? '<div class="letter-body' + (clamp ? ' collapsed' : '') + '">' +
          letterHtml(segments) + '</div>' +
          (plain.length > 600
            ? '<div class="letter-actions"><button type="button" ' +
              'class="btn btn-see-more" data-letter-toggle="' +
              person.key + '">' + (expanded ? 'See less ↑' : 'See more ↓') +
              '</button></div>'
            : '')
        : '<p class="muted letter-empty">No cover letter yet.</p>') +
      '</div>';
  }

  function detailsHtml(offer) {
    var panels =
      infoPanel('Why it fits / gaps', 'dot-emerald', offer.whyFit, true) +
      infoPanel('Contract / salary', 'dot-amber', offer.contractSalary) +
      infoPanel('Eligibility / notes', 'dot-sky', offer.eligibility) +
      infoPanel('Paperwork / visa', 'dot-violet', offer.paperwork) +
      infoPanel('Contacts', 'dot-stone', offer.contacts) +
      (offer.link && !isHttpUrl(offer.link)
        ? infoPanel('Posting', 'dot-stone', offer.link) : '');
    return '<div class="details">' +
      (panels ? '<div class="info-grid">' + panels + '</div>' : '') +
      '<div class="cv-actions">' +
      PEOPLE.map(function (p) {
        return '<button type="button" class="btn cv-btn cv-btn-' + p.key +
          '" data-cv-download="' + p.key + '">↓ Download CV — ' + p.name +
          '</button>';
      }).join('') +
      PEOPLE.map(function (p) {
        return '<button type="button" class="btn cv-open cv-open-' + p.key +
          '" data-cv-open="' + p.key + '">Open PDF — ' + p.name + '</button>';
      }).join('') + '</div>' +
      '<div class="letters">' +
      PEOPLE.map(function (p) { return letterPanel(offer, p); }).join('') +
      '</div></div>';
  }

  function cardHtml(offer) {
    var expanded = state.expandedId === offer.id;
    var fit = effectiveFit(offer);
    var metaRest = [offer.country, offer.postDate]
      .filter(Boolean).join(' · ');
    return '<article class="card" data-id="' + esc(offer.id) + '">' +
      '<div class="card-main"><div class="card-body">' +
      '<h2>' + esc(offer.title) + ' ' +
      (fit
        ? '<span class="badge' + (fit === 'Strong' ? ' badge-strong' : '') +
          '">' + esc(fit) + '</span> '
        : '') +
      '<span class="category">' + esc(offer.tabLabel || offer.tab) +
      '</span></h2>' +
      '<div class="meta"><strong>' + esc(offer.employer || '') + '</strong>' +
      (metaRest ? ' · ' + esc(metaRest) : '') + '</div>' +
      (offer.workplace
        ? '<div class="meta workplace">' + esc(offer.workplace) + '</div>' : '') +
      '<div class="card-actions">' +
      '<button type="button" class="btn btn-teal' + (expanded ? ' is-hide' : '') +
      '" data-details>' + (expanded ? 'Hide details' : 'Details & letters') +
      '</button>' +
      (isHttpUrl(offer.link)
        ? '<a class="btn btn-blue" href="' + esc(offer.link) +
          '" target="_blank" rel="noopener noreferrer">Posting ↗</a>'
        : '') +
      '<button type="button" class="btn delete-btn" data-delete>Delete</button>' +
      '</div></div>' +
      '<div class="right-rail">' +
      PEOPLE.map(function (p) { return toggleButton(offer, p); }).join('') +
      '</div></div>' +
      (expanded ? detailsHtml(offer) : '') +
      '</article>';
  }

  function renderCards() {
    var list = visibleOffers();
    els.cards.innerHTML = list.map(cardHtml).join('');
    els.retry.hidden = true;
    els['empty-text'].textContent = 'No offers match these filters.';
    els.empty.hidden = list.length > 0;
    els.cards.querySelectorAll('.card').forEach(function (card) {
      var offer = state.offers.filter(function (o) {
        return o.id === card.getAttribute('data-id');
      })[0];
      if (!offer) return;
      card.querySelector('[data-details]').addEventListener('click', function () {
        state.expandedId = state.expandedId === offer.id ? null : offer.id;
        renderCards();
      });
      card.querySelector('[data-delete]').addEventListener('click', function () {
        openDelete(offer);
      });
      card.querySelectorAll('[data-toggle]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          toggleApplied(offer, btn.getAttribute('data-toggle'));
        });
      });
      card.querySelectorAll('[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          copyLetter(offer, btn.getAttribute('data-copy'), btn);
        });
      });
      card.querySelectorAll('[data-copy-subject]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          copySubject(offer, btn.getAttribute('data-copy-subject'), btn);
        });
      });
      card.querySelectorAll('[data-letter-toggle]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var key = offer.id + '|' + btn.getAttribute('data-letter-toggle');
          state.letterExpanded[key] = !state.letterExpanded[key];
          renderCards();
        });
      });
      card.querySelectorAll('[data-cv-download]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          downloadCv(offer, btn.getAttribute('data-cv-download'), false);
        });
      });
      card.querySelectorAll('[data-cv-open]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          downloadCv(offer, btn.getAttribute('data-cv-open'), true);
        });
      });
    });
  }

  /* ---------- toggle ---------- */
  function toggleApplied(offer, personKey) {
    var person = PEOPLE.filter(function (p) { return p.key === personKey; })[0];
    var key = offer.id + '|' + personKey;
    if (state.saving[key]) return;
    var previous = !!offer[person.field];
    var next = !previous;
    offer[person.field] = next; // optimistic
    state.saving[key] = true;
    delete state.retry[key];
    renderCards(); renderStats(); renderTabs();
    api({
      action: 'toggle', tab: offer.tab, link: offer.link,
      title: offer.title, employer: offer.employer,
      person: personKey, value: next
    }).then(function (data) {
      delete state.saving[key];
      if (data.ok && data.value === next) {
        saveCache();
        state.savedFlash = key;
        notice(person.name + (next ? ' marked applied' : ' unmarked') +
          ' — ' + offer.title + ' at ' + offer.employer + '.');
        renderCards();
        setTimeout(function () {
          if (state.savedFlash === key) { state.savedFlash = null; renderCards(); }
        }, 2500);
      } else {
        throw new Error(data.error || 'not confirmed');
      }
    }).catch(function () {
      delete state.saving[key];
      offer[person.field] = previous; // revert
      state.retry[key] = true;
      notice('Could not save ' + person.name + "'s applied state for " +
        offer.employer + ' — tap Retry.', true);
      toast('Save failed — change reverted.', true);
      renderCards(); renderStats(); renderTabs();
    });
  }

  /* ---------- copy email subject ---------- */
  function copySubject(offer, personKey, btn) {
    var person = PEOPLE.filter(function (p) { return p.key === personKey; })[0];
    var text = subjectLine(offer, person);
    function done() {
      btn.textContent = '✓ Copied';
      notice(person.name + "'s email subject copied — " + offer.title + '.');
      setTimeout(function () { btn.textContent = 'Copy'; }, 2500);
    }
    function failed() {
      notice('Copy failed — select the subject text manually.', true);
      toast('Copy failed — select the subject text manually.', true);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(failed);
    } else failed();
  }

  /* ---------- copy letter (rich text, links preserved) ---------- */
  function copyLetter(offer, personKey, btn) {
    var person = PEOPLE.filter(function (p) { return p.key === personKey; })[0];
    var segments = offer[person.letter] || [];
    var plain = letterPlain(segments);
    var html = '<div>' + letterHtml(segments).replace(/\n/g, '<br>') + '</div>';
    function done() {
      btn.textContent = '✓ Copied';
      notice(person.name + "'s cover letter copied — " + offer.title +
        ' at ' + offer.employer + '.');
      setTimeout(function () { btn.textContent = 'Copy'; }, 2500);
    }
    function failed() {
      notice('Copy failed — select the letter text manually.', true);
      toast('Copy failed — select the letter text manually.', true);
    }
    if (navigator.clipboard && window.ClipboardItem) {
      navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' })
      })]).then(done).catch(function () {
        navigator.clipboard.writeText(plain).then(done).catch(failed);
      });
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(plain).then(done).catch(failed);
    } else failed();
  }

  /* ---------- CV download / open ---------- */
  function ensureProfiles() {
    if (state.profiles) return Promise.resolve(state.profiles);
    if (state.profilesPromise) return state.profilesPromise;
    var promise = apiWithRetry({ action: 'profiles' }, LIST_ATTEMPTS, 1000)
      .then(function (data) {
        if (!data.ok) throw new Error(data.error || 'profiles failed');
        state.profiles = data.profiles;
        return state.profiles;
      }).then(function (profiles) {
        if (state.profilesPromise === promise) state.profilesPromise = null;
        return profiles;
      }, function (err) {
        if (state.profilesPromise === promise) state.profilesPromise = null;
        throw err;
      });
    state.profilesPromise = promise;
    return promise;
  }
  function downloadCv(offer, personKey, openInstead) {
    var person = PEOPLE.filter(function (p) { return p.key === personKey; })[0];
    ensureProfiles().then(function (profiles) {
      var result = window.CVGen.generateCV(profiles[personKey], offer);
      var blob = new Blob([result.bytes], { type: 'application/pdf' });
      var url = URL.createObjectURL(blob);
      if (openInstead) {
        var win = window.open(url, '_blank');
        if (!win) {
          notice('Popup blocked — use Download CV instead.', true);
        } else {
          notice('Opened ' + person.name + "'s CV for " + offer.employer + '.');
        }
      } else {
        var a = document.createElement('a');
        a.href = url;
        a.download = result.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        notice('Downloaded ' + result.filename + ' — ' + person.name +
          "'s CV for " + offer.title + ' at ' + offer.employer + '.');
      }
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    }).catch(function () {
      notice('Could not generate the CV — check your connection and retry.', true);
      toast('CV generation failed.', true);
    });
  }

  /* ---------- delete ---------- */
  var pendingDelete = null, deleteInFlight = false;
  function openDelete(offer) {
    pendingDelete = offer;
    els['modal-body'].textContent = offer.title + ' at ' + offer.employer;
    els['modal-error'].hidden = true;
    els['modal-confirm'].disabled = false;
    els['modal-confirm'].textContent = 'Delete permanently';
    els['modal-backdrop'].hidden = false;
    els['modal-cancel'].focus();
  }
  function closeDelete() {
    if (deleteInFlight) return;
    pendingDelete = null;
    els['modal-backdrop'].hidden = true;
  }
  els['modal-cancel'].addEventListener('click', closeDelete);
  els['modal-backdrop'].addEventListener('click', function (ev) {
    if (ev.target === els['modal-backdrop']) closeDelete();
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && !els['modal-backdrop'].hidden) closeDelete();
  });
  els['modal-confirm'].addEventListener('click', function () {
    if (!pendingDelete || deleteInFlight) return;
    var offer = pendingDelete;
    deleteInFlight = true;
    els['modal-confirm'].disabled = true;
    els['modal-confirm'].textContent = 'Deleting…';
    els['modal-error'].hidden = true;
    api({
      action: 'delete', tab: offer.tab, link: offer.link,
      title: offer.title, employer: offer.employer
    }).then(function (data) {
      if (!data.ok) throw new Error(data.error || 'delete failed');
      state.offers = state.offers.filter(function (o) { return o.id !== offer.id; });
      saveCache();
      if (state.expandedId === offer.id) state.expandedId = null;
      deleteInFlight = false;
      pendingDelete = null;
      els['modal-backdrop'].hidden = true;
      notice('Deleted ' + offer.title + ' at ' + offer.employer + '.');
      renderAll();
    }).catch(function (err) {
      deleteInFlight = false;
      els['modal-confirm'].disabled = false;
      els['modal-confirm'].textContent = 'Delete permanently';
      els['modal-error'].textContent =
        'Delete failed (' + err.message + ') — the offer was kept. Try again.';
      els['modal-error'].hidden = false;
      notice('Delete failed for ' + offer.employer + ' — offer kept.', true);
    });
  });

  /* ---------- boot ---------- */
  var saved = null;
  try { saved = localStorage.getItem(TOKEN_KEY); } catch (e) { /* ignore */ }
  if (saved) {
    state.token = saved;
    showApp();
    // Instant paint from the last successful sync, then refresh behind it.
    var cached = readCache();
    if (cached) {
      state.offers = dedupe(cached.offers);
      state.lastLoaded = cached.savedAt || 0;
      renderAll();
    }
    load(false);
  } else {
    clearCache(); // no stored passphrase: never show cached offers
    showGate();
  }
})();
