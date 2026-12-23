// rs-shim.js
// Ersetzt die claude.ai-Artifact-Funktionen (db, user, assets, sample) durch Supabase.
// Das Dashboard aus dem Artifact bleibt unveraendert, es ruft window.claude.use(...) auf.
// Hier wird window.claude mit einer Supabase-Umsetzung bereitgestellt.
(function(){
  "use strict";
  var cfg = window.RS_CONFIG || {};
  var configured = cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && !/^HIER_/.test(cfg.SUPABASE_URL) && !/^HIER_/.test(cfg.SUPABASE_ANON_KEY);
  var sb = (configured && window.supabase) ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;
  var recovering = false;

  var uuid = function(){ return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + "-" + Math.random().toString(36).slice(2)); };

  // ---------- window.claude ----------
  window.claude = { use: function(name){
    if(name === "db") return Promise.resolve(sb ? dbShim() : null);
    if(name === "user") return Promise.resolve(sb ? userShim() : null);
    if(name === "assets") return Promise.resolve(sb ? assetsShim() : null);
    // KI-Auswertung laeuft spaeter ueber den Worker, vorerst nicht verfuegbar
    if(name === "sample") return Promise.resolve(null);
    return Promise.resolve(null);
  }};

  // ---------- RS: kleiner Helfer fuer das Frontend (Zugriffstoken fuer die Mail-API) ----------
  window.RS = {
    token: async function(){
      if(!sb) return null;
      try { var r = await sb.auth.getSession(); return (r.data && r.data.session) ? r.data.session.access_token : null; }
      catch(e){ return null; }
    }
  };

  // ---------- db: eine Tabelle "docs" (collection, id, data jsonb) ----------
  function dbShim(){ return { collection: function(col){ return collectionShim(col); } }; }
  function collectionShim(col){
    return {
      doc: function(id){ return docShim(col, id); },
      onSnapshot: function(cb, errcb){ return subscribe(col, cb, errcb); }
    };
  }
  function docShim(col, id){
    var docId = id || uuid();
    return {
      id: docId,
      set: async function(data){
        var row = { collection: col, id: docId, data: data, updated_at: new Date().toISOString() };
        var res = await sb.from("docs").upsert(row, { onConflict: "collection,id" });
        if(res.error) throw mapDbError(res.error);
      },
      delete: async function(){
        var res = await sb.from("docs").delete().eq("collection", col).eq("id", docId);
        if(res.error) throw mapDbError(res.error);
      }
    };
  }
  function mapDbError(e){
    var msg = (e && (e.message || e.msg)) || "Datenbankfehler";
    var code = "unknown";
    if(e && (e.code === "42501" || /row-level security|permission denied/i.test(msg))) code = "invalid_argument";
    else if(/quota|disk full|too large|payload too large/i.test(msg)) code = "quota_exceeded";
    var err = new Error(msg); err.code = code; return err;
  }

  var channels = {};
  function subscribe(col, cb, errcb){
    async function load(){
      try {
        var res = await sb.from("docs").select("id,data").eq("collection", col);
        if(res.error){ if(errcb) errcb(res.error); return; }
        var docs = (res.data || []).map(function(r){ return { id: r.id, data: (function(d){ return function(){ return d; }; })(r.data) }; });
        cb({ docs: docs, metadata: { fromCache: false } });
      } catch(e){ if(errcb) errcb(e); }
    }
    load();
    try {
      if(channels[col]) sb.removeChannel(channels[col]);
      channels[col] = sb.channel("docs-" + col)
        .on("postgres_changes", { event: "*", schema: "public", table: "docs", filter: "collection=eq." + col }, function(){ load(); })
        .subscribe();
    } catch(e){}
  }

  // ---------- user ----------
  function userShim(){
    return {
      id: async function(){ var u = await currentUser(); return u ? u.id : null; },
      can: async function(){ return true; }, // alle Teamkonten duerfen schreiben
      me: async function(){
        var u = await currentUser(); if(!u) return { name:"", role:"" };
        var name = nameOf(u), role = "";
        try {
          var res = await sb.from("profiles").select("*").eq("id", u.id).maybeSingle();
          if(res && res.data){ if(res.data.name) name = res.data.name; role = res.data.role || ""; }
        } catch(e){}
        return { name: name, role: role };
      },
      profiles: async function(ids){
        var out = {};
        try {
          var res = await sb.from("profiles").select("id,name").in("id", ids || []);
          (res.data || []).forEach(function(r){ out[r.id] = { name: r.name || "" }; });
        } catch(e){}
        return out;
      }
    };
  }
  async function currentUser(){ try { var r = await sb.auth.getUser(); return r && r.data ? r.data.user : null; } catch(e){ return null; } }
  function nameOf(u){ if(!u) return ""; return (u.user_metadata && u.user_metadata.name) || (u.email || "").split("@")[0]; }

  // ---------- assets: Supabase Storage, Bucket "uploads" ----------
  function assetsShim(){
    return {
      upload: async function(file){
        var id = uuid();
        var res = await sb.storage.from("uploads").upload(id, file, { contentType: file.type || "application/octet-stream", upsert: false });
        if(res.error) throw mapAssetError(res.error);
        return { id: id };
      }
    };
  }
  function mapAssetError(e){
    var msg = (e && e.message) || "Upload fehlgeschlagen"; var m = msg.toLowerCase(); var code = "quota_or_state";
    if(/maximum allowed size|too large|payload too large/.test(m)) code = "too_large";
    else if(/mime|content type|not supported/.test(m)) code = "unsupported_type";
    else if(/rate/.test(m)) code = "rate_limited";
    var err = new Error(msg); err.code = code; return err;
  }

  // ---------- Fotos und Pruefberichte anzeigen ----------
  // Verweise auf /_blob/<id> werden mit der eigenen Anmeldung in zeitlich begrenzte
  // Speicher-Links umgewandelt. Dafuer ist kein geheimer Schluessel im Worker noetig.
  var blobUrls = {};
  function blobUrl(id){
    var c = blobUrls[id];
    if(!c || Date.now() - c.t > 50 * 60 * 1000){
      c = blobUrls[id] = { t: Date.now(), p: sb.storage.from("uploads").createSignedUrl(id, 3600).then(function(r){
        if(r.error || !r.data){ delete blobUrls[id]; return null; }
        return r.data.signedUrl;
      }, function(){ delete blobUrls[id]; return null; }) };
    }
    return c.p;
  }
  function resolveBlobs(){
    document.querySelectorAll('img[src^="/_blob/"],a[href^="/_blob/"]').forEach(function(el){
      var attr = el.tagName === "IMG" ? "src" : "href", old = el.getAttribute(attr);
      if(el.getAttribute("data-blob") === old) return;
      el.setAttribute("data-blob", old);
      blobUrl(decodeURIComponent(old.slice(7))).then(function(u){ if(u && el.getAttribute(attr) === old) el.setAttribute(attr, u); });
    });
  }
  if(sb) new MutationObserver(resolveBlobs).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- Anmeldung ----------
  function style(){
    if(document.getElementById("rsAuthStyle")) return;
    var s = document.createElement("style"); s.id = "rsAuthStyle";
    s.textContent = ".rsAuth{position:fixed;inset:0;z-index:9999;background:#131814;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,system-ui,sans-serif}" +
      ".rsCard{width:100%;max-width:380px;background:#1b221d;border:1px solid #2e3a31;border-radius:16px;padding:30px 28px;color:#e7ede8}" +
      ".rsCard h1{font-size:1.5rem;margin:0 0 4px}.rsCard p{color:#9fada3;margin:0 0 20px;font-size:.95rem}" +
      ".rsCard label{display:block;font-size:.75rem;letter-spacing:.06em;text-transform:uppercase;color:#9fada3;margin:14px 0 4px}" +
      ".rsCard input{width:100%;box-sizing:border-box;background:#232c26;border:1px solid #3c4a40;border-radius:10px;padding:12px;color:#e7ede8;font-size:1rem}" +
      ".rsCard button{width:100%;margin-top:22px;background:#6fc79c;color:#0f1a14;border:0;border-radius:10px;padding:13px;font-size:1rem;font-weight:600;cursor:pointer}" +
      ".rsCard button:disabled{opacity:.55;cursor:not-allowed}.rsErr{color:#e08a7a;font-size:.9rem;margin-top:14px;min-height:1.2em}";
    document.head.appendChild(s);
  }
  function showLogin(){
    style();
    var wrap = document.createElement("div"); wrap.className = "rsAuth";
    wrap.innerHTML = '<form class="rsCard" id="rsForm">' +
      '<h1>ReSoilution GmbH</h1><p>Bitte mit E-Mail und Passwort anmelden.</p>' +
      '<label for="rsEmail">E-Mail</label><input id="rsEmail" type="email" autocomplete="username" required>' +
      '<label for="rsPw">Passwort</label><input id="rsPw" type="password" autocomplete="current-password" required>' +
      '<button type="submit" id="rsBtn">Anmelden</button>' +
      '<div class="rsErr" id="rsErr"></div>' +
      '<p style="margin:16px 0 0;text-align:center"><a href="#" id="rsForgot" style="color:#9fada3;font-size:.9rem">Passwort vergessen oder zum ersten Mal hier?</a></p></form>';
    document.body.appendChild(wrap);
    var form = wrap.querySelector("#rsForm");
    form.addEventListener("submit", async function(e){
      e.preventDefault();
      var btn = wrap.querySelector("#rsBtn"), err = wrap.querySelector("#rsErr");
      err.textContent = ""; btn.disabled = true; btn.textContent = "Anmeldung laeuft ...";
      var res = await sb.auth.signInWithPassword({ email: wrap.querySelector("#rsEmail").value.trim(), password: wrap.querySelector("#rsPw").value });
      if(res.error){ err.textContent = "Anmeldung fehlgeschlagen. Bitte E-Mail und Passwort pruefen."; btn.disabled = false; btn.textContent = "Anmelden"; return; }
      location.reload();
    });
    wrap.querySelector("#rsForgot").addEventListener("click", async function(e){
      e.preventDefault();
      var err = wrap.querySelector("#rsErr");
      var email = wrap.querySelector("#rsEmail").value.trim();
      if(!email){ err.style.color = "#e08a7a"; err.textContent = "Bitte zuerst oben deine E-Mail-Adresse eintragen."; return; }
      var redirect = location.origin + location.pathname;
      var res = await sb.auth.resetPasswordForEmail(email, { redirectTo: redirect });
      err.style.color = "#6fc79c";
      err.textContent = res.error ? "Konnte die E-Mail nicht senden. Bitte Adresse pruefen." : "Wir haben dir einen Link geschickt. Darueber kannst du dein Passwort setzen.";
    });
  }
  function showSetPassword(){
    style();
    if(document.getElementById("rsSetPw")) return;
    var wrap = document.createElement("div"); wrap.className = "rsAuth"; wrap.id = "rsSetPw";
    wrap.innerHTML = '<form class="rsCard" id="rsSetForm">' +
      '<h1>Passwort setzen</h1><p>Bitte ein neues Passwort fuer dein Konto vergeben.</p>' +
      '<label for="rsNew">Neues Passwort</label><input id="rsNew" type="password" autocomplete="new-password" minlength="8" required>' +
      '<label for="rsNew2">Passwort wiederholen</label><input id="rsNew2" type="password" autocomplete="new-password" minlength="8" required>' +
      '<button type="submit" id="rsSetBtn">Passwort speichern</button><div class="rsErr" id="rsSetErr"></div></form>';
    document.body.appendChild(wrap);
    wrap.querySelector("#rsSetForm").addEventListener("submit", async function(e){
      e.preventDefault();
      var err = wrap.querySelector("#rsSetErr"), btn = wrap.querySelector("#rsSetBtn");
      var a = wrap.querySelector("#rsNew").value, b = wrap.querySelector("#rsNew2").value;
      err.style.color = "#e08a7a";
      if(a.length < 8){ err.textContent = "Mindestens 8 Zeichen."; return; }
      if(a !== b){ err.textContent = "Die beiden Passwoerter stimmen nicht ueberein."; return; }
      btn.disabled = true; btn.textContent = "Speichert ...";
      var res = await sb.auth.updateUser({ password: a });
      if(res.error){ err.textContent = "Konnte nicht gespeichert werden. Bitte spaeter erneut versuchen."; btn.disabled = false; btn.textContent = "Passwort speichern"; return; }
      err.style.color = "#6fc79c"; err.textContent = "Passwort gesetzt. Du wirst angemeldet ...";
      setTimeout(function(){ location.href = location.origin + location.pathname; }, 1200);
    });
  }
  function showBanner(text){
    style();
    var wrap = document.createElement("div"); wrap.className = "rsAuth";
    wrap.innerHTML = '<div class="rsCard"><h1>ReSoilution GmbH</h1><p>' + text + '</p></div>';
    document.body.appendChild(wrap);
  }

  async function gate(){
    if(!configured){ showBanner("Das Backend ist noch nicht verbunden. Bitte die Supabase-Zugangsdaten in rs-config.js eintragen."); return; }
    // Passwort-Wiederherstellung: wer ueber den Link aus der E-Mail kommt, setzt zuerst ein Passwort
    try {
      sb.auth.onAuthStateChange(function(event){ if(event === "PASSWORD_RECOVERY"){ recovering = true; showSetPassword(); } });
      if(/\btype=recovery\b/.test(location.hash || "")){ recovering = true; showSetPassword(); }
    } catch(e){}
    var r = await sb.auth.getSession();
    if(recovering) return;
    if(!(r.data && r.data.session)){ showLogin(); return; }
    // angemeldet: Abmelden-Link in die Fusszeile der App setzen, sobald sie da ist
    try {
      var foot = document.querySelector(".side-foot");
      if(foot && !document.getElementById("rsLogout")){
        var a = document.createElement("a"); a.id = "rsLogout"; a.href = "#"; a.textContent = "Abmelden"; a.style.color = "#9fada3";
        a.addEventListener("click", async function(e){ e.preventDefault(); await sb.auth.signOut(); location.reload(); });
        foot.appendChild(a);
      }
    } catch(e){}
  }

  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", gate);
  else gate();
})();
