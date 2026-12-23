/* cv.js — dependency-free tailored one-page CV PDF generator.
 * No CDN code: a compromised third-party script could read the stored
 * passphrase, so the PDF is written by hand here (raw PDF syntax,
 * Helvetica core font, link annotations).
 * Works in the browser (window.CVGen) and in Node (module.exports)
 * so the generator can be unit-tested locally.
 */
(function (global) {
  'use strict';

  var PAGE_W = 595.28, PAGE_H = 841.89; // A4 pt
  var MARGIN = 42;
  var CONTENT_W = PAGE_W - MARGIN * 2;

  var MOBILE_STUDIOS = ['justplay', 'tripledot', 'voodoo', 'kolibri',
    'superbloom', 'proxify', 'lion studios', 'kwalee', 'rollic',
    'saygames', 'azur games', 'supersonic', 'homa'];
  var MOBILE_SIGNALS = ['mobile', 'casual', 'hypercasual', 'hyper-casual',
    'playable', 'ads', 'advertising', 'analytics', 'sdk', 'subscription',
    'iap', 'in-app purchase', 'liveops', 'live ops', 'android', 'ios',
    'monetisation', 'monetization'];
  var STRONG_SIGNALS = ['hypercasual', 'hyper-casual', 'casual', 'playable',
    'monetisation', 'monetization', 'analytics', 'sdk', 'liveops',
    'live ops', 'in-app purchase', 'iap'];

  function lc(s) { return String(s == null ? '' : s).toLowerCase(); }
  function hasAny(hay, needles) {
    for (var i = 0; i < needles.length; i++) {
      if (hay.indexOf(needles[i]) !== -1) return true;
    }
    return false;
  }

  /* ---------- offer classification ---------- */
  function classify(offer) {
    var tab = offer.tab || '';
    var title = lc(offer.title), why = lc(offer.whyFit);
    var employer = lc(offer.employer), workplace = lc(offer.workplace);
    var country = lc(offer.country), elig = lc(offer.eligibility);
    var isDotnet = tab.indexOf('.NET') !== -1 ||
      /\b(\.net|asp\.net|backend|back-end)\b/.test(title);
    var isXR = /\b(xr|vr|ar|quest|hololens|mixed reality|virtual reality|augmented reality)\b/
      .test(title + ' ' + why);
    var isCanada = /canada|manitoba|toronto|calgary|vancouver|winnipeg|montreal|montréal/
      .test(country + ' ' + title + ' ' + why + ' ' + elig);
    var namedStudio = hasAny(employer, MOBILE_STUDIOS);
    var signalText = title + ' ' + employer + ' ' + workplace + ' ' + why;
    var mobileSignal = hasAny(signalText, MOBILE_SIGNALS);
    var strongSignal = hasAny(signalText, STRONG_SIGNALS);
    var pcConsoleBackend = /\b(pc|console|backend|back-end|server)\b/.test(title);
    var monetisationRelevant = false;
    if (!isDotnet) {
      if (namedStudio || strongSignal) monetisationRelevant = true;
      else if (mobileSignal && !isXR && !pcConsoleBackend) monetisationRelevant = true;
      else if (mobileSignal && strongSignal) monetisationRelevant = true;
    }
    var variant = isDotnet ? 'dotnet' : (isXR ? 'xr' : 'mobile');
    return {
      variant: variant, isCanada: isCanada, isDotnet: isDotnet, isXR: isXR,
      monetisationRelevant: monetisationRelevant,
      mobileGamesSection: monetisationRelevant
    };
  }

  /* Keyword scoring: title+tab weight 3, why+eligibility weight 2. */
  function scoreTags(tags, offer) {
    var strong = lc(offer.title) + ' ' + lc(offer.tabLabel || offer.tab);
    var weak = lc(offer.whyFit) + ' ' + lc(offer.eligibility);
    var score = 0;
    (tags || []).forEach(function (t) {
      var tag = lc(t);
      if (strong.indexOf(tag) !== -1) score += 3;
      else if (weak.indexOf(tag) !== -1) score += 2;
    });
    return score;
  }
  function ranked(items, offer, keepOrderOnTie) {
    return items.map(function (item, i) {
      return { item: item, i: i, s: scoreTags(item.tags, offer) };
    }).sort(function (a, b) {
      return b.s - a.s || (keepOrderOnTie ? a.i - b.i : a.i - b.i);
    }).map(function (x) { return x.item; });
  }

  /* ---------- text metrics (Helvetica approximations) ---------- */
  function charW(ch, size, bold) {
    var w;
    if ('ilj.,:;\'|! '.indexOf(ch) !== -1) w = 0.28;
    else if ('mwMW'.indexOf(ch) !== -1) w = 0.86;
    else if (ch >= 'A' && ch <= 'Z') w = 0.67;
    else if (ch >= '0' && ch <= '9') w = 0.556;
    else if ('-–—/()'.indexOf(ch) !== -1) w = 0.36;
    else w = 0.5;
    return w * size * (bold ? 1.04 : 1);
  }
  function textW(text, size, bold) {
    var w = 0;
    for (var i = 0; i < text.length; i++) w += charW(text[i], size, bold);
    return w;
  }
  function wrap(text, size, bold, maxW) {
    var words = String(text).split(/\s+/).filter(Boolean);
    var lines = [], cur = '';
    words.forEach(function (word) {
      var trial = cur ? cur + ' ' + word : word;
      if (textW(trial, size, bold) <= maxW || !cur) cur = trial;
      else { lines.push(cur); cur = word; }
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  function sanitize(s) {
    return String(s == null ? '' : s)
      .replace(/★/g, ' stars').replace(/–/g, '-').replace(/—/g, '-')
      .replace(/‘|’/g, "'").replace(/“|”/g, '"')
      .replace(/·/g, '|').replace(/…/g, '...')
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
  }

  /* ---------- layout ----------
   * A line: {segments:[{text,url?,bold?}], size, bold, align, gapBefore,
   *          color:[r,g,b], x? (indent), width?}
   */
  function buildLines(profile, offer, cls) {
    var lines = [];
    function add(segments, opts) {
      opts = opts || {};
      if (typeof segments === 'string') segments = [{ text: segments }];
      lines.push({
        segments: segments.map(function (s) {
          return { text: sanitize(s.text), url: s.url || null,
                   bold: !!(s.bold || opts.bold) };
        }),
        size: opts.size || 9.5, bold: !!opts.bold,
        align: opts.align || 'left', gapBefore: opts.gapBefore || 0,
        color: opts.color || [0.11, 0.14, 0.16],
        x: opts.x || 0, width: opts.width || CONTENT_W,
        sameRow: !!opts.sameRow
      });
    }
    function para(text, opts) {
      opts = opts || {};
      wrap(sanitize(text), opts.size || 9.5, opts.bold,
           (opts.width || CONTENT_W) - (opts.x || 0))
        .forEach(function (l, i) {
          add(l, Object.assign({}, opts,
            { gapBefore: i === 0 ? (opts.gapBefore || 0) : 0 }));
        });
    }
    function heading(text) {
      add(text.toUpperCase(), { size: 10.5, bold: true, gapBefore: 9,
        color: [0.06, 0.46, 0.43] });
    }
    function bullet(text, boldPrefix) {
      var full = (boldPrefix ? boldPrefix + ' ' : '') + text;
      var wrapped = wrap(sanitize(full), 9.5, false, CONTENT_W - 14);
      wrapped.forEach(function (l, i) {
        if (i === 0 && boldPrefix) {
          var rest = l.slice(sanitize(boldPrefix).length).replace(/^ /, '');
          add([{ text: '- ' }, { text: sanitize(boldPrefix) + ' ', bold: true },
               { text: rest }], { x: 14 });
        } else {
          add((i === 0 ? '- ' : '') + l, { x: 14 });
        }
      });
    }

    /* Header — centred; role alone; contacts/links centred. */
    add(profile.name, { size: 19, bold: true, align: 'center' });
    var headline = cls.isCanada && profile.headlines.canada
      ? profile.headlines.canada
      : (profile.headlines[cls.variant] || profile.headlines.mobile);
    add(headline, { size: 11.5, bold: true, align: 'center', gapBefore: 2 });
    var contactBits = [profile.location];
    if (profile.phone) contactBits.push(profile.phone);
    if (profile.email) contactBits.push(profile.email);
    add(contactBits.join('  |  '), { size: 9, align: 'center', gapBefore: 3 });
    var linkSegs = [];
    (profile.headerLinks || []).forEach(function (l, i) {
      if (i) linkSegs.push({ text: '   |   ' });
      linkSegs.push({ text: l.label, url: l.url });
    });
    if (linkSegs.length) add(linkSegs, { size: 9, align: 'center', gapBefore: 1 });

    /* Summary */
    heading('Summary');
    var pitch = profile.summaryPitch[cls.variant] || profile.summaryPitch.mobile;
    var summary = 'Applying for the ' + offer.title + ' role at ' +
      offer.employer + ', I bring ' + pitch + ' ' + profile.summaryCloser;
    para(summary);

    /* Strong points — up to 4, keyword-ranked; monetisation forced. */
    heading('Strong points for this role');
    var points = ranked(profile.strongPoints.slice(), offer);
    if (cls.monetisationRelevant && profile.monetisationPoint) {
      points = points.filter(function (p) { return p !== profile.monetisationPoint; });
      points.unshift(profile.monetisationPoint);
    }
    points.slice(0, 4).forEach(function (p) { bullet(p.text); });

    /* Experience — relevance-ranked bullets, fixed counts per role. */
    heading('Professional experience');
    profile.experience.forEach(function (role, ri) {
      add([{ text: role.title + ' - ' + role.employer, bold: true },
           { text: '   ' + role.dates }],
          { size: 9.8, gapBefore: ri === 0 ? 1 : 5 });
      var cap = role.bulletCap || 3;
      if (cls.mobileGamesSection && ri < 2) cap = Math.min(cap, 2);
      ranked(role.bullets.slice(), offer).slice(0, cap)
        .forEach(function (b) { bullet(b.text); });
    });

    /* Mobile games — two columns, Mehlaba full-width last. */
    if (cls.mobileGamesSection && profile.mobileGames && profile.mobileGames.length) {
      heading('Mobile games worked on');
      var games = profile.mobileGames.slice();
      var mehlaba = null;
      games = games.filter(function (g) {
        if (/mehlaba/i.test(g.title)) { mehlaba = g; return false; }
        return true;
      });
      var colW = (CONTENT_W - 16) / 2;
      for (var i = 0; i < games.length; i += 2) {
        [games[i], games[i + 1]].forEach(function (g, ci) {
          if (!g) return;
          add([{ text: '- ' },
               { text: g.title, url: g.url, bold: true },
               { text: ' - ' + g.desc }],
              { size: 9, x: ci === 0 ? 0 : colW + 16, width: colW,
                sameRow: ci === 1 });
        });
      }
      if (mehlaba) {
        add([{ text: '- ' },
             { text: mehlaba.title, url: mehlaba.url, bold: true },
             { text: ' - ' + mehlaba.desc }], { size: 9 });
      }
    } else if (profile.shippedProjects && profile.shippedProjects.length) {
      heading('Shipped projects');
      ranked(profile.shippedProjects.slice(), offer).slice(0, 3)
        .forEach(function (p) { bullet(p.text, p.name + ' -'); });
    }

    /* Skills — all lines relevance-ranked, top group label bold. */
    heading('Skills');
    ranked(profile.skills.slice(), offer).forEach(function (s, i) {
      var wrapped = wrap(sanitize(s.label + ': ' + s.text), 9.5, false, CONTENT_W);
      wrapped.forEach(function (l, li) {
        if (li === 0) {
          var label = sanitize(s.label) + ':';
          add([{ text: label + ' ', bold: i === 0 },
               { text: l.slice(label.length).replace(/^ /, '') }]);
        } else add(l);
      });
    });

    heading('Education & languages');
    para(profile.education);
    if (profile.languages) para(profile.languages);
    if (profile.certifications) para('Certifications: ' + profile.certifications);

    return { lines: lines, headline: headline };
  }

  /* ---------- PDF writing ---------- */
  function pdfEscape(s) {
    return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }
  function toWinAnsiBytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      out.push(c <= 0xFF ? c : 0x3F);
    }
    return out;
  }

  function renderPdf(lines, scale) {
    var annots = [];
    var content = [];
    var y = PAGE_H - MARGIN;
    var lineH = function (size) { return size * 1.32 * scale; };

    lines.forEach(function (line) {
      var size = line.size * scale;
      if (!line.sameRow) y -= (line.gapBefore * scale) + lineH(line.size);
      var totalW = 0;
      line.segments.forEach(function (s) {
        totalW += textW(s.text, size, s.bold);
      });
      var x = MARGIN + (line.x || 0);
      if (line.align === 'center') x = MARGIN + (CONTENT_W - totalW) / 2;
      line.segments.forEach(function (seg) {
        var w = textW(seg.text, size, seg.bold);
        if (seg.text) {
          content.push('BT /' + (seg.bold ? 'F2' : 'F1') + ' ' +
            size.toFixed(2) + ' Tf ' +
            line.color.map(function (c) { return c.toFixed(3); }).join(' ') +
            ' rg ' + x.toFixed(2) + ' ' + y.toFixed(2) + ' Td (' +
            pdfEscape(seg.text) + ') Tj ET');
          if (seg.url) {
            annots.push({ x: x, y: y, w: w, size: size, url: seg.url });
          }
        }
        x += w;
      });
    });
    var bottom = y;
    return { content: content.join('\n'), annots: annots, bottom: bottom };
  }

  function assemblePdf(rendered) {
    var objects = []; // 1-based; objects[i] is body string for object i+1
    function addObj(body) { objects.push(body); return objects.length; }

    var fontRegular = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    var fontBold = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    var contentBytes = toWinAnsiBytes(rendered.content);
    var contentObj = addObj('<< /Length ' + contentBytes.length + ' >>\nstream\n' +
      rendered.content + '\nendstream');
    var annotIds = rendered.annots.map(function (a) {
      var rect = [a.x, a.y - a.size * 0.25, a.x + a.w, a.y + a.size * 0.95]
        .map(function (n) { return n.toFixed(2); }).join(' ');
      return addObj('<< /Type /Annot /Subtype /Link /Rect [' + rect +
        '] /Border [0 0 0] /A << /S /URI /URI (' + pdfEscape(a.url) + ') >> >>');
    });
    var pageObj = addObj('<< /Type /Page /Parent PAGES_REF /MediaBox [0 0 ' +
      PAGE_W + ' ' + PAGE_H + '] /Resources << /Font << /F1 ' + fontRegular +
      ' 0 R /F2 ' + fontBold + ' 0 R >> >> /Contents ' + contentObj + ' 0 R' +
      (annotIds.length
        ? ' /Annots [' + annotIds.map(function (id) { return id + ' 0 R'; }).join(' ') + ']'
        : '') + ' >>');
    var pagesObj = addObj('<< /Type /Pages /Kids [' + pageObj + ' 0 R] /Count 1 >>');
    objects[pageObj - 1] = objects[pageObj - 1].replace('PAGES_REF', pagesObj + ' 0 R');
    var catalogObj = addObj('<< /Type /Catalog /Pages ' + pagesObj + ' 0 R >>');

    /* Serialize with byte-accurate xref (WinAnsi: 1 char = 1 byte). */
    var out = '%PDF-1.4\n';
    var offsets = [0];
    objects.forEach(function (body, i) {
      offsets.push(toWinAnsiBytes(out).length);
      out += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
    });
    var xrefPos = toWinAnsiBytes(out).length;
    out += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
    for (var i = 1; i <= objects.length; i++) {
      out += ('0000000000' + offsets[i]).slice(-10) + ' 00000 n \n';
    }
    out += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' +
      catalogObj + ' 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF';
    return new Uint8Array(toWinAnsiBytes(out));
  }

  function fileNameFor(profile, offer) {
    var employer = sanitize(offer.employer || 'Company')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    var name = profile.fileBase + '-CV-' + employer + '.pdf';
    if (name.length > 60) {
      name = name.slice(0, 56).replace(/-+$/, '') + '.pdf';
    }
    return name;
  }

  function generateCV(profile, offer) {
    var cls = classify(offer);
    var built = buildLines(profile, offer, cls);
    var scale = 1, rendered = renderPdf(built.lines, scale);
    while (rendered.bottom < MARGIN - 6 && scale > 0.72) {
      scale -= 0.03;
      rendered = renderPdf(built.lines, scale);
    }
    var bytes = assemblePdf(rendered);
    var plainText = built.lines.map(function (l) {
      return l.segments.map(function (s) { return s.text; }).join('');
    }).join('\n');
    return {
      bytes: bytes,
      filename: fileNameFor(profile, offer),
      meta: {
        pages: 1, scale: scale, headline: built.headline,
        variant: cls.variant, isCanada: cls.isCanada,
        mobileGamesSection: cls.mobileGamesSection,
        linkCount: rendered.annots.length,
        links: rendered.annots.map(function (a) { return a.url; }),
        bottom: rendered.bottom, text: plainText
      }
    };
  }

  var api = { generateCV: generateCV, classify: classify,
              fileNameFor: fileNameFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.CVGen = api;
})(typeof window !== 'undefined' ? window : globalThis);
