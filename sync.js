/* منصور - المزامنة السحابية (Firebase Realtime Database)
   الملف ده بيشتغل جنب البرنامج. لو حصل أي خطأ فيه، البرنامج بيفضل شغال من الذاكرة المحلية زي ما هو.
   بيانات المحل بتتخزن في: shops/<حساب صاحب المحل>/records/... وكل جهاز بيبعت بس اللي اتغير. */
(function () {
  'use strict';

  var SDK_VERSION = '10.14.1';
  var SDK_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';
  var SDK_FILES = ['firebase-app-compat.js', 'firebase-auth-compat.js', 'firebase-database-compat.js'];

  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyBFdEjJol5a0h193956OWYmClb3v95PUP4',
    authDomain: 'mansour-pos.firebaseapp.com',
    databaseURL: 'https://mansour-pos-default-rtdb.europe-west1.firebasedatabase.app',
    projectId: 'mansour-pos',
    storageBucket: 'mansour-pos.firebasestorage.app',
    messagingSenderId: '310329934100',
    appId: '1:310329934100:web:fa3fb8319818da81608201'
  };

  // رقم الموبايل هو اسم الحساب فقط، مش بيتعمل عليه أي رسالة SMS.
  var EMAIL_DOMAIN = 'mansour-pos.app';
  var SECTIONS = ['items', 'sales', 'customers', 'suppliers', 'expenses', 'movements'];
  var APPEND_ONLY = ['movements', 'sales', 'expenses'];
  var STATE_KEY = 'mansour_sync_v1';

  /* ------------------------------------------------------------------ */
  /* أدوات مساعدة                                                        */
  /* ------------------------------------------------------------------ */

  function clone(v) {
    return v === undefined ? v : JSON.parse(JSON.stringify(v));
  }

  // نص ثابت لنفس المحتوى مهما اختلف ترتيب المفاتيح (ريال تايم داتابيز بيرجع المفاتيح بترتيب مختلف)
  function canon(v) {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).sort().map(function (k) {
      return JSON.stringify(k) + ':' + canon(v[k]);
    }).join(',') + '}';
  }

  // ريال تايم داتابيز بيرجع المصفوفات المتسلسلة كمصفوفة، وغير المتسلسلة ككائن.
  function toArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      var keys = Object.keys(v).sort(function (a, b) { return Number(a) - Number(b); });
      if (keys.length && keys.every(function (k) { return String(Number(k)) === String(k); })) {
        return keys.map(function (k) { return v[k]; });
      }
    }
    return [];
  }

  function normalizeRecord(section, rec, id) {
    if (!rec || typeof rec !== 'object') return null;
    var out = clone(rec);
    if (out.id === undefined || out.id === null) out.id = id;
    if (section === 'sales') out.lines = toArray(out.lines);
    if (section === 'customers' || section === 'suppliers') out.log = toArray(out.log);
    return out;
  }

  function recordMap(list) {
    var map = {};
    toArray(list).forEach(function (r) {
      if (r && r.id !== undefined && r.id !== null) map[String(r.id)] = r;
    });
    return map;
  }

  function sameJson(a, b) {
    return canon(a) === canon(b);
  }

  function sortedKeys(o) {
    return Object.keys(o || {}).sort();
  }

  function mapsEqual(a, b) {
    var ka = sortedKeys(a), kb = sortedKeys(b);
    if (ka.length !== kb.length) return false;
    for (var i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return false;
      if (!sameJson(a[ka[i]], b[kb[i]])) return false;
    }
    return true;
  }

  function normPhone(raw) {
    var d = String(raw || '').replace(/[^0-9]/g, '');
    if (d.indexOf('00') === 0) d = d.slice(2);
    if (d.length === 11 && d.charAt(0) === '0') d = '20' + d.slice(1);
    else if (d.length === 10 && d.charAt(0) === '1') d = '20' + d;
    return d;
  }

  function phoneToEmail(phone) {
    return 'p' + phone + '@' + EMAIL_DOMAIN;
  }

  /* ------------------------------------------------------------------ */
  /* الدمج: الحالة المحلية + السحابة -> حالة واحدة                        */
  /* ------------------------------------------------------------------ */

  function mergeShop(localDb, known, tombstones, shop, opts) {
    opts = opts || {};
    var out = { db: {}, known: {}, tombstones: {}, changed: false, adopt: false };
    var localMaps = {}, remoteMaps = {}, remoteStamps = {}, remoteTombs = {};
    var shopRecords = (shop && shop.records) || {};
    var shopStamps = (shop && shop.stamps) || {};
    var shopTombs = (shop && shop.tombstones) || {};
    var localKnown = known || {};
    var localTombs = tombstones || {};

    SECTIONS.forEach(function (s) {
      localMaps[s] = recordMap(localDb && localDb[s]);
      remoteMaps[s] = {};
      var rr = shopRecords[s] || {};
      Object.keys(rr).forEach(function (id) {
        var rec = normalizeRecord(s, rr[id], id);
        if (rec) remoteMaps[s][id] = rec;
      });
      remoteStamps[s] = shopStamps[s] || {};
      remoteTombs[s] = shopTombs[s] || {};
    });

    var shopHasData = SECTIONS.some(function (s) { return Object.keys(remoteMaps[s]).length > 0; });

    function localStamp(section, id) {
      var k = localKnown[section] && localKnown[section][id];
      return k ? Number(k.stamp) || 0 : 0;
    }

    // أقدم ختم لسجل معين (لدمج كميات المخزون)
    function stampOfRemote(section, id) {
      return Number(remoteStamps[section] && remoteStamps[section][id]) || 0;
    }

    // تواريخ الحذف: الأحدث يفوز
    var newTombs = {};
    SECTIONS.forEach(function (s) {
      newTombs[s] = {};
      var ids = {};
      Object.keys(remoteTombs[s] || {}).forEach(function (id) { ids[id] = 1; });
      Object.keys(localTombs[s] || {}).forEach(function (id) { ids[id] = 1; });
      Object.keys(ids).forEach(function (id) {
        var a = Number((remoteTombs[s] || {})[id]) || 0;
        var b = Number((localTombs[s] || {})[id]) || 0;
        newTombs[s][id] = Math.max(a, b);
      });
    });

    var newKnown = {};
    SECTIONS.forEach(function (s) { newKnown[s] = {}; });

    // جهاز جديد (مفيش بيانات محلية أصلية) والسحابة فيها بيانات: نتبنى نسخة السحابة بالكامل.
    if (opts.fresh && shopHasData) {
      out.adopt = true;
      SECTIONS.forEach(function (s) {
        out.db[s] = [];
        Object.keys(remoteMaps[s]).forEach(function (id) {
          var rec = remoteMaps[s][id];
          out.db[s].push(rec);
          newKnown[s][id] = { json: canon(rec), stamp: stampOfRemote(s, id) };
        });
      });
      out.known = newKnown;
      out.tombstones = newTombs;
      out.changed = true;
      return out;
    }

    function pickWinner(section, id, l, r) {
      var lS = l ? localStamp(section, id) : 0;
      var rS = r ? stampOfRemote(section, id) : 0;
      var t = Number(newTombs[section][id]) || 0;
      if (!l && !r) return null;
      if (t && t >= Math.max(lS, rS)) return null;           // محذوف
      if (!l) return { rec: r, remoteJson: canon(r), lS: 0, rS: rS };
      if (!r) return { rec: l, remoteJson: null, lS: lS, rS: 0 };
      if (sameJson(l, r)) return { rec: l, remoteJson: canon(r), lS: lS, rS: rS };
      if (rS >= lS) return { rec: r, remoteJson: canon(r), lS: lS, rS: rS };
      return { rec: l, remoteJson: canon(r), lS: lS, rS: rS };
    }

    // ديون العملاء والموردين: السجل بيتجمع (مفيش حركة بتضيع) والرصيد بيتحسب من جديد
    function mergeLedgerRecord(section, id, l, r) {
      var lS = localStamp(section, id), rS = stampOfRemote(section, id);
      var winnerIsRemote = rS >= lS;
      var win = clone(winnerIsRemote ? r : l);
      var lose = winnerIsRemote ? l : r;
      var winLog = toArray(win.log).slice();
      var seen = {};
      winLog.forEach(function (e) { seen[canon(e)] = 1; });
      var extra = 0;
      toArray(lose && lose.log).forEach(function (e) {
        var k = canon(e);
        if (!seen[k]) { seen[k] = 1; winLog.push(e); extra += Number(e.amount) || 0; }
      });
      win.log = winLog;
      win.balance = (Number(win.balance) || 0) + extra;
      return win;
    }

    // الأصناف: باقي البيانات من الأحدث، والكمية = كمية النسخة الأحدث + الحركات اللي هي لسه ما شافتهاش.
    // مهم: الحركة اللي صاحب النسخة الأحدث عملها بنفسه محسوبة جوه كميته، فما ينفعش تتضاف تاني
    // (ده اللي كان بيخلي الكمية تتضاعف: 4 تتحسب 8).
    function roundQty(n) { var v = Number(n); return isFinite(v) ? Math.round(v * 100) / 100 : 0; }
    function mergeItemRecord(id, l, r, mergedMovements, localOnlyIds, remoteOnlyIds) {
      var lS = localStamp('items', id), rS = stampOfRemote('items', id);
      var winnerIsRemote = rS >= lS;
      var win = clone(winnerIsRemote ? r : l);
      var winnerStamp = Math.max(lS, rS);
      var loserStamp = Math.min(lS, rS);
      var loserIds = winnerIsRemote ? (localOnlyIds || {}) : (remoteOnlyIds || {});
      if (winnerStamp) {
        var delta = 0;
        toArray(mergedMovements).forEach(function (m) {
          if (!m || String(m.itemId) !== String(id)) return;
          var d = Number(m.delta) || 0;
          if (!d) return;
          var t = Date.parse(m.date || '') || 0;
          // حركة أحدث من النسختين: مفيش نسخة فيهم حسبتها
          if (t > winnerStamp) { delta += d; return; }
          // حركة لسه مرفوعتش من الجهاز اللي نسخته أقدم: صاحب النسخة الأحدث ما يعرفهاش
          if (t > loserStamp && loserIds[String(m.id)]) delta += d;
        });
        if (delta) win.qty = roundQty((Number(win.qty) || 0) + delta);
      }
      return win;
    }

    // 1) الحركات والفواتير والمصروفات والعملاء والموردين
    var merged = {};
    var order = ['movements', 'sales', 'expenses', 'customers', 'suppliers'];
    order.forEach(function (section) {
      var list = [];
      var ids = {};
      Object.keys(localMaps[section]).forEach(function (id) { ids[id] = 1; });
      Object.keys(remoteMaps[section]).forEach(function (id) { ids[id] = 1; });
      Object.keys(ids).forEach(function (id) {
        var l = localMaps[section][id] || null;
        var r = remoteMaps[section][id] || null;
        var chosen = pickWinner(section, id, l, r);
        if (!chosen) return;
        var rec = chosen.rec;
        if (l && r && !sameJson(l, r) && (section === 'customers' || section === 'suppliers')) {
          rec = mergeLedgerRecord(section, id, l, r);
        }
        list.push(rec);
        // لو النسخة المحلية هي اللي كسبت أو اتغيرت عن السحابة، لازم تترفع تاني
        if (chosen.remoteJson !== null && canon(rec) === chosen.remoteJson) {
          newKnown[section][id] = { json: canon(rec), stamp: Math.max(chosen.lS, chosen.rS) };
        }
      });
      merged[section] = list;
    });

    // 2) الأصناف بعد ما عرفنا كل حركات المخزون
    // الحركات اللي موجودة على جهاز واحد بس (لسه ما اتزامنتش) هي اللي بتحتاج تتضاف للكمية
    var localOnlyMovementIds = {}, remoteOnlyMovementIds = {};
    Object.keys(localMaps.movements).forEach(function (id) {
      if (!remoteMaps.movements[id]) localOnlyMovementIds[id] = 1;
    });
    Object.keys(remoteMaps.movements).forEach(function (id) {
      if (!localMaps.movements[id]) remoteOnlyMovementIds[id] = 1;
    });
    (function () {
      var section = 'items';
      var list = [];
      var ids = {};
      Object.keys(localMaps.items).forEach(function (id) { ids[id] = 1; });
      Object.keys(remoteMaps.items).forEach(function (id) { ids[id] = 1; });
      Object.keys(ids).forEach(function (id) {
        var l = localMaps.items[id] || null;
        var r = remoteMaps.items[id] || null;
        var chosen = pickWinner(section, id, l, r);
        if (!chosen) return;
        var rec = chosen.rec;
        if (l && r) rec = mergeItemRecord(id, l, r, merged.movements, localOnlyMovementIds, remoteOnlyMovementIds);
        list.push(rec);
        if (chosen.remoteJson !== null && canon(rec) === chosen.remoteJson) {
          newKnown[section][id] = { json: canon(rec), stamp: Math.max(chosen.lS, chosen.rS) };
        }
      });
      merged.items = list;
    })();

    // هل اتغير حاجة عن اللي على الجهاز؟
    SECTIONS.forEach(function (s) {
      if (!mapsEqual(recordMap(merged[s]), localMaps[s])) out.changed = true;
    });

    out.db = merged;
    out.known = newKnown;
    out.tombstones = newTombs;
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* الجزء الخاص بالمتصفح                                                */
  /* ------------------------------------------------------------------ */

  if (typeof window === 'undefined') {
    // للاختبار فقط
    module.exports = { mergeShop: mergeShop, normPhone: normPhone, phoneToEmail: phoneToEmail };
    return;
  }

  var sync = {
    uid: null,
    phone: '',
    ref: null,
    auth: null,
    database: null,
    known: {},
    tombstones: {},
    primed: false,
    listening: false,
    online: false,
    freshPending: false,
    lastSync: 0,
    busy: false,
    error: ''
  };

  function readAppDb() {
    var out = {};
    var src = (typeof db !== 'undefined' && db) ? db : {};
    SECTIONS.forEach(function (s) {
      out[s] = Array.isArray(src[s]) ? src[s] : [];
    });
    return out;
  }

  function writeAppDb(next) {
    var target = {};
    SECTIONS.forEach(function (s) { target[s] = next[s] || []; });
    // نحافظ على أي مفاتيح إضافية موجودة عند المستخدم
    try {
      var current = (typeof db !== 'undefined' && db) ? db : {};
      Object.keys(current).forEach(function (k) {
        if (!(k in target)) target[k] = current[k];
      });
    } catch (e) {}
    db = target;
    try { localStorage.setItem('upholstery', JSON.stringify(target)); } catch (e) {}
  }

  function persistState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify({
        uid: sync.uid,
        phone: sync.phone,
        known: sync.known,
        tombstones: sync.tombstones,
        lastSync: sync.lastSync
      }));
    } catch (e) {}
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STATE_KEY);
      if (!raw) return;
      var st = JSON.parse(raw);
      sync.known = st.known || {};
      sync.tombstones = st.tombstones || {};
      sync.lastSync = st.lastSync || 0;
      sync.phone = st.phone || '';
      sync.savedUid = st.uid || '';
    } catch (e) {}
  }

  function $(id) { return document.getElementById(id); }

  function fmtTime(ms) {
    if (!ms) return 'لسه';
    try {
      return new Date(ms).toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
    } catch (e) { return ''; }
  }

  function updateUi() {
    var statusEl = $('syncStatus');
    if (!statusEl) return;
    var signedInEl = $('syncSignedIn');
    var signInEl = $('syncSignIn');
    var text;
    if (!sync.uid) {
      if (!sync.auth && sync.savedUid) {
        // الجهاز كان متزامن، ومكتبة المزامنة مش اتحملت (غالبًا مفيش إنترنت)
        text = 'مفيش إنترنت دلوقتي. بياناتك كلها على الجهاز والمزامنة هترجع لوحدها أول ما النت يرجع.';
        if (signInEl) signInEl.style.display = 'none';
        if (signedInEl) signedInEl.style.display = 'none';
        statusEl.textContent = text;
        statusEl.className = 'muted';
        return;
      }
      text = sync.error || 'المزامنة متوقفة على الجهاز ده. فعّلها بالرقم والكود السري تحت.';
      if (signInEl) signInEl.style.display = 'block';
      if (signedInEl) signedInEl.style.display = 'none';
    } else {
      if (sync.error) text = sync.error;
      else if (!sync.online) text = 'مفيش إنترنت دلوقتي. كل اللي بتعمله محفوظ على الجهاز وهيتزامن أول ما النت يرجع.';
      else if (!sync.primed) text = 'بيتم الاتصال بالسحابة…';
      else text = 'متصل بالسحابة ✓';
      if (signInEl) signInEl.style.display = 'none';
      if (signedInEl) signedInEl.style.display = 'block';
      var lbl = $('syncPhoneLabel');
      if (lbl) lbl.textContent = sync.phone ? '+' + sync.phone : '';
      var last = $('syncLast');
      if (last) last.textContent = fmtTime(sync.lastSync);
    }
    statusEl.textContent = text;
    statusEl.className = sync.error ? 'muted low' : 'muted';
  }

  function setError(msg) {
    sync.error = msg || '';
    updateUi();
  }

  /* ---------------- قراءة وكتابة السحابة ---------------- */

  function computeDiff() {
    var cur = readAppDb();
    var changes = [];
    SECTIONS.forEach(function (section) {
      var known = sync.known[section] || (sync.known[section] = {});
      var seen = {};
      cur[section].forEach(function (rec) {
        if (!rec || rec.id === undefined || rec.id === null) return;
        var id = String(rec.id);
        seen[id] = 1;
        var json = canon(rec);
        var k = known[id];
        if (!k || k.json !== json) changes.push({ section: section, id: id, record: rec });
      });
      Object.keys(known).forEach(function (id) {
        if (!seen[id]) changes.push({ section: section, id: id, record: null });
      });
    });
    return changes;
  }

  function flush() {
    if (!sync.ref || !sync.primed) return;
    var changes = computeDiff();
    if (!changes.length) { updateUi(); return; }
    var updates = {};
    var ts = Date.now();
    changes.forEach(function (ch) {
      var base = 'records/' + ch.section + '/' + ch.id;
      if (ch.record) {
        updates[base] = ch.record;
        updates['stamps/' + ch.section + '/' + ch.id] = ts;
      } else {
        updates[base] = null;
        updates['stamps/' + ch.section + '/' + ch.id] = null;
        updates['tombstones/' + ch.section + '/' + ch.id] = ts;
      }
    });
    updates.meta = { schema: 1, app: 'mansour-pos', updatedAt: ts };
    sync.ref.update(updates).then(function () {
      changes.forEach(function (ch) {
        sync.known[ch.section] = sync.known[ch.section] || {};
        sync.tombstones[ch.section] = sync.tombstones[ch.section] || {};
        if (ch.record) {
          sync.known[ch.section][ch.id] = { json: canon(ch.record), stamp: ts };
        } else {
          delete sync.known[ch.section][ch.id];
          sync.tombstones[ch.section][ch.id] = ts;
        }
      });
      sync.lastSync = ts;
      sync.error = '';
      persistState();
      updateUi();
    }).catch(function (err) {
      setError('تعذر الحفظ في السحابة: ' + describeError(err) + '. بياناتك محفوظة على الجهاز.');
    });
  }

  // أي سجل اتحذف على الجهاز قبل ما نوصل للسحابة بيتسجل كحذف، عشان ما يرجعش تاني
  function collectLocalTombstones() {
    var cur = readAppDb();
    SECTIONS.forEach(function (section) {
      var known = sync.known[section] || (sync.known[section] = {});
      var seen = {};
      cur[section].forEach(function (r) { if (r && r.id !== undefined && r.id !== null) seen[String(r.id)] = 1; });
      Object.keys(known).forEach(function (id) {
        if (!seen[id]) {
          sync.tombstones[section] = sync.tombstones[section] || {};
          sync.tombstones[section][id] = Date.now();
          delete known[id];
        }
      });
    });
  }

  function applyRemote(shop) {
    try {
      collectLocalTombstones();
      var res = mergeShop(readAppDb(), sync.known, sync.tombstones, shop, { fresh: sync.freshPending });
      sync.freshPending = false;
      sync.known = res.known;
      sync.tombstones = res.tombstones;
      if (res.changed) {
        writeAppDb(res.db);
        try { if (typeof render === 'function') render(); } catch (e) {}
      }
      sync.lastSync = Date.now();
      sync.error = '';
      persistState();
      updateUi();
    } catch (err) {
      setError('تعذر دمج بيانات السحابة: ' + describeError(err));
    }
  }

  function prime() {
    if (sync.primed || !sync.ref) return;
    sync.ref.once('value').then(function (snap) {
      if (sync.primed) return;
      sync.primed = true;
      sync.error = '';
      applyRemote(snap.val());
      attachListener();
      flush();
    }).catch(function (err) {
      setError('تعذر قراءة البيانات من السحابة: ' + describeError(err));
    });
  }

  function attachListener() {
    if (!sync.ref || sync.listening) return;
    sync.listening = true;
    sync.ref.on('value', function (snap) {
      if (!sync.primed) return;
      applyRemote(snap.val());
    }, function (err) {
      setError('انقطع الاتصال بالسحابة: ' + describeError(err));
    });
  }

  function describeError(err) {
    var code = (err && err.code) || '';
    if (code.indexOf('permission-denied') >= 0 || code === 'PERMISSION_DENIED') return 'مفيش صلاحية للحساب ده';
    if (code.indexOf('network') >= 0) return 'مشكلة في الإنترنت';
    if (code.indexOf('unavailable') >= 0) return 'السحابة مش متاحة دلوقتي';
    return (err && err.message) ? String(err.message).slice(0, 120) : 'خطأ غير معروف';
  }

  /* ---------------- الدخول ---------------- */

  function signInWithPhone(phone, code) {
    var email = phoneToEmail(phone);
    var auth = sync.auth;
    return auth.signInWithEmailAndPassword(email, code).catch(function (err) {
      var c = (err && err.code) || '';
      if (/user-not-found|invalid-credential|invalid-login-credentials|wrong-password/.test(c)) {
        return auth.createUserWithEmailAndPassword(email, code).catch(function (err2) {
          var c2 = (err2 && err2.code) || '';
          if (/email-already-in-use/.test(c2)) {
            return auth.signInWithEmailAndPassword(email, code).catch(function () {
              throw { code: 'app/wrong-code' };
            });
          }
          throw err2;
        });
      }
      throw err;
    });
  }

  function friendlyAuthError(err) {
    var c = (err && err.code) || '';
    if (c === 'app/wrong-code' || /invalid-credential|wrong-password|invalid-login/.test(c)) return 'الرقم أو الكود السري غلط.';
    if (/password-does-not-meet|weak-password/.test(c)) return 'الكود السري لازم يكون 8 حروف أو أرقام على الأقل.';
    if (/too-many-requests/.test(c)) return 'محاولات كتير غلط. استنى شوية وجرب تاني.';
    if (/network|unavailable|offline/.test(c)) return 'مفيش إنترنت. جرّب لما النت يرجع.';
    if (/email-already-in-use/.test(c)) return 'الرقم ده متسجل بكود تاني. اكتب نفس الكود القديم.';
    return 'تعذر تسجيل الدخول: ' + describeError(err);
  }

  function doSignIn() {
    var phoneEl = $('syncPhone'), codeEl = $('syncCode');
    var phone = normPhone(phoneEl && phoneEl.value);
    var code = (codeEl && codeEl.value) || '';
    if (!phone || phone.length < 10) { setError('اكتب رقم الموبايل صح، مثال: 01098297870'); return; }
    if (code.length < 8) { setError('الكود السري لازم يكون 8 حروف أو أرقام على الأقل.'); return; }
    if (!sync.auth) {
      // المكتبة لسه بتتحمل: بنحفظ الطلب وننفذه أول ما تجهز
      sync.pendingSignIn = { phone: phone, code: code };
      setError('بيتم تجهيز المزامنة… استنى ثانية.');
      return;
    }
    if (sync.busy) return;
    sync.busy = true;
    sync.error = '';
    updateUi();
    var statusEl = $('syncStatus');
    if (statusEl) statusEl.textContent = 'بيتم تسجيل الدخول…';
    signInWithPhone(phone, code).then(function () {
      sync.busy = false;
      if (codeEl) codeEl.value = '';
      sync.phone = phone;
      persistState();
    }).catch(function (err) {
      sync.busy = false;
      setError(friendlyAuthError(err));
    });
  }

  // بينده عليها البرنامج بعد كل حفظ محلي
  function onLocalSave() {
    if (!sync.uid) return;
    if (!sync.primed) return;   // هتترفع لوحدها أول ما الاتصال بالسحابة يتم
    flush();
  }

  function doSignOut() {
    if (!sync.auth) return;
    if (!confirm('هيتم إيقاف المزامنة على الجهاز ده. البيانات هتفضل على الجهاز عادي. تكمل؟')) return;
    try {
      if (sync.ref) { sync.ref.off(); }
    } catch (e) {}
    sync.listening = false;
    sync.primed = false;
    sync.uid = null;
    sync.ref = null;
    sync.error = '';
    persistState();
    sync.auth.signOut().then(updateUi).catch(function () { updateUi(); });
  }

  function doSyncNow() {
    if (!sync.uid) return;
    sync.error = '';
    if (!sync.online) { setError('مفيش إنترنت دلوقتي. أول ما يرجع هيتزامن لوحده.'); return; }
    if (!sync.primed) prime(); else flush();
    updateUi();
  }

  /* ---------------- التهيئة ---------------- */

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('failed ' + src)); };
      document.head.appendChild(s);
    });
  }

  function startFirebase() {
    try {
      if (!window.firebase || !firebase.initializeApp) throw new Error('no sdk');
      if (!firebase.apps || !firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      sync.auth = firebase.auth();
      sync.database = firebase.database();
      try { sync.database.setPersistenceEnabled(true); } catch (e) {}
    } catch (e) {
      setError('المزامنة مش متاحة على الجهاز ده دلوقتي. البرنامج شغال عادي.');
      return;
    }

    if (sync.pendingSignIn) {
      var p = sync.pendingSignIn;
      sync.pendingSignIn = null;
      var pe = $('syncPhone'), ce = $('syncCode');
      if (pe) pe.value = p.phone;
      if (ce) ce.value = p.code;
      sync.error = '';
      doSignIn();
    }

    sync.auth.onAuthStateChanged(function (user) {
      if (!user) {
        sync.uid = null;
        sync.ref = null;
        sync.primed = false;
        sync.listening = false;
        updateUi();
        return;
      }
      sync.uid = user.uid;
      sync.ref = sync.database.ref('shops/' + user.uid);
      sync.primed = false;
      sync.error = '';
      if (!sync.phone) {
        var em = (user.email || '');
        var m = /^p([0-9]+)@/.exec(em);
        if (m) sync.phone = m[1];
      }
      updateUi();
      // نستنى تأكيد الاتصال قبل أي رفع، عشان منكتبش فوق بيانات موجودة
      if (sync.watchConnected) return;
      sync.watchConnected = true;
      var connected = sync.database.ref('.info/connected');
      connected.on('value', function (snap) {
        sync.online = !!snap.val();
        if (sync.online) {
          prime();
          if (sync.primed) flush();
        }
        updateUi();
      });
    });
  }

  function boot() {
    loadState();
    sync.freshPending = localStorage.getItem('mansour_fresh_install') === '1';
    window.MansourSync = {
      signIn: doSignIn,
      signOut: doSignOut,
      syncNow: doSyncNow,
      onLocalSave: onLocalSave,
      _state: sync
    };
    updateUi();
    var chain = Promise.resolve();
    SDK_FILES.forEach(function (f) {
      chain = chain.then(function () { return loadScript(SDK_BASE + f); });
    });
    chain.then(function () {
      // بنحفظ مكتبة فايربيز في كاش الجهاز عشان تشتغل من غير إنترنت
      try {
        if (window.caches && caches.open) {
          caches.open('mansour-sdk-v1').then(function (c) {
            SDK_FILES.forEach(function (f) { c.add(SDK_BASE + f).catch(function () {}); });
          }).catch(function () {});
        }
      } catch (e) {}
      startFirebase();
    }).catch(function () {
      setError('مكتبة المزامنة مش موجودة على الجهاز. البرنامج شغال عادي بدون مزامنة.');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
