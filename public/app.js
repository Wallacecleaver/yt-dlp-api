(function () {
  const $ = (s) => document.querySelector(s);

  async function api(path, opts) {
    const options = Object.assign({ credentials: "same-origin" }, opts);
    if (options.body !== undefined) {
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch("/dashboard/api" + path, options);
    if (res.status === 401) { location.reload(); throw new Error("Session expirée."); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Erreur " + res.status);
    return data;
  }

  function fmtBytes(n) {
    if (n < 1024) return n + " o";
    if (n < 1048576) return (n / 1024).toFixed(0) + " Ko";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " Mo";
    return (n / 1073741824).toFixed(2) + " Go";
  }
  function fmtAge(ms) {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 60) return m + " min";
    if (m < 1440) return Math.round(m / 60) + " h";
    return Math.round(m / 1440) + " j";
  }
  function say(el, text, kind) { el.textContent = text || ""; el.className = "msg" + (kind ? " " + kind : ""); }

  async function loadStatus() {
    try {
      const s = await api("/status");
      $("#st-version").textContent = s.ytdlp || "introuvable";
      $("#st-cookies").textContent = s.cookies.present ? s.cookies.count + " cookies" + (s.cookies.hasAuth ? " (connecté)" : "") : "aucun";
      $("#st-cache").textContent = s.cache.files + " vidéo(s) · " + fmtBytes(s.cache.bytes);
      $("#st-active").textContent = s.activeDownloads + " en cours · " + s.waiting + " en file";
    } catch (e) { $("#st-version").textContent = e.message; }
  }

  function showVideo(url, apiPath) {
    $("#trailer-video").src = url;
    $("#trailer-api").value = location.origin + apiPath;
    $("#trailer-result").hidden = false;
  }

  async function loadCache() {
    const body = $("#cache-body");
    body.textContent = "";
    try {
      const { files } = await api("/cache");
      $("#cache-empty").hidden = files.length > 0;
      for (const f of files) {
        const tr = document.createElement("tr");
        for (const text of [f.id, fmtBytes(f.bytes), fmtAge(f.mtime)]) {
          const td = document.createElement("td");
          td.textContent = text;
          tr.appendChild(td);
        }
        const actions = document.createElement("td");
        actions.className = "actions";
        const play = document.createElement("button");
        play.className = "ghost small"; play.textContent = "Lire";
        play.addEventListener("click", () => { showVideo("/dashboard/trailer/" + f.id + ".mp4", "/trailer/" + f.id + ".mp4"); $("#trailer-result").scrollIntoView({ behavior: "smooth" }); });
        const del = document.createElement("button");
        del.className = "ghost danger small"; del.textContent = "Supprimer";
        del.addEventListener("click", async () => { await api("/cache/" + f.id, { method: "DELETE" }); refresh(); });
        actions.append(play, del);
        tr.appendChild(actions);
        body.appendChild(tr);
      }
    } catch (e) { $("#cache-empty").hidden = false; $("#cache-empty").textContent = e.message; }
  }

  function refresh() { loadStatus(); loadCache(); }

  $("#trailer-go").addEventListener("click", async () => {
    const btn = $("#trailer-go"), msg = $("#trailer-msg");
    const url = $("#trailer-url").value.trim();
    if (!url) return say(msg, "Saisis un lien ou un identifiant YouTube.", "error");
    btn.disabled = true;
    say(msg, "Téléchargement en cours… (peut prendre quelques secondes)");
    try {
      const r = await api("/trailer", { method: "POST", body: { url } });
      say(msg, "Prêt · " + fmtBytes(r.bytes), "ok");
      showVideo(r.url, r.apiPath);
      refresh();
    } catch (e) { say(msg, e.message, "error"); }
    btn.disabled = false;
  });
  $("#trailer-url").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#trailer-go").click(); });
  $("#trailer-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("#trailer-api").value); say($("#trailer-msg"), "URL copiée.", "ok"); }
    catch { $("#trailer-api").select(); }
  });

  $("#cache-clear").addEventListener("click", async () => {
    if (!confirm("Vider tout le cache vidéo ?")) return;
    await api("/cache", { method: "DELETE" });
    refresh();
  });

  $("#cookies-save").addEventListener("click", async () => {
    const msg = $("#cookies-msg");
    try {
      const s = await api("/cookies", { method: "POST", body: { cookies: $("#cookies-text").value } });
      $("#cookies-text").value = "";
      say(msg, s.count + " cookies enregistrés" + (s.hasAuth ? " (session Google détectée)." : " (aucune session Google détectée)."), s.hasAuth ? "ok" : "");
      refresh();
    } catch (e) { say(msg, e.message, "error"); }
  });
  $("#cookies-delete").addEventListener("click", async () => {
    await api("/cookies", { method: "DELETE" });
    say($("#cookies-msg"), "Cookies supprimés.", "ok");
    refresh();
  });

  refresh();
  setInterval(loadStatus, 15000);
})();
