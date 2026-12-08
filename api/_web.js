
// Utilidades compartidas: búsqueda en Google vía Bright Data y lectura de la web de un negocio.
// Variables: BRIGHTDATA_API_KEY, BRIGHTDATA_ZONE (zona SERP API); BRIGHTDATA_URL (opcional, por defecto https://api.brightdata.com/request)
const RE = /[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const BASURA = /\.(png|jpe?g|gif|webp|svg|css|js)$|example\.|ejemplo|tudominio|dominio\.com|sentry|wixpress|^(no-?reply|privacy|privacidad|dpo|rgpd|abuse)@/i;
const GRATIS = /@(gmail|hotmail|outlook|yahoo|telefonica|movistar)\./;
// Directorios, redes, medios y administraciones: no son "la web del negocio"
const BLOQ = /(^|\.)(facebook|instagram|google|youtube|tiktok|twitter|x|linkedin|pinterest|paginasamarillas|tripadvisor|yelp|einforma|infoempresa|axesor|cylex|qdq|doctoralia|booking|airbnb|idealista|fotocasa|wikipedia|milanuncios|infojobs|11870|foursquare|thefork|eltenedor|cronoshare|habitissimo|topdoctors|elpais|abc|lavanguardia|europasur|diariodecadiz|andaluciainformacion|gob|junta-andalucia|wordpress|blogspot|wixsite|amazon|ebay)\./i;
const BLOQ_TLD = /\.(gob\.es|gov|edu)$/i;

const llano = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

const hayBD = () => !!(process.env.BRIGHTDATA_API_KEY && process.env.BRIGHTDATA_ZONE);

const ENDPOINT = () => process.env.BRIGHTDATA_URL || "https://api.brightdata.com/request";
const vista = (t) => String(t || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

// Saca la lista "organic" de la respuesta de Bright Data. Acepta el JSON directo o envuelto en {body: ...}.
// Devuelve un array (puede estar vacío) o null si la respuesta no es JSON legible.
function extraer(txt) {
  try {
    let j = JSON.parse(txt);
    if (j && j.body !== undefined) {
      if (typeof j.body === "string") { try { j = JSON.parse(j.body); } catch { return null; } } else j = j.body;
    }
    if (!j || typeof j !== "object") return null;
    return Array.isArray(j.organic) ? j.organic : [];
  } catch { return null; }
}

async function pedir(cuerpo) {
  const r = await fetch(ENDPOINT(), {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.BRIGHTDATA_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE, ...cuerpo }),
    signal: AbortSignal.timeout(25000),
  });
  if (r.status === 401 || r.status === 403) throw new Error("Bright Data rechaza la clave o la zona");
  const txt = await r.text();
  const info = [r.status, r.headers.get("x-brd-err-code"), r.headers.get("x-brd-err-msg") || r.headers.get("x-luminati-error")].filter(Boolean).join(" ");
  return { ok: r.ok, txt, info };
}

// Búsqueda en Google. Primero con el formato documentado por Bright Data (json + parsed); si no sirve, con el antiguo (raw + brd_json)
async function google(q) {
  const u = "https://www.google.com/search?q=" + encodeURIComponent(q) + "&hl=es&gl=es";
  const intentos = [{ url: u, format: "json", data_format: "parsed" }, { url: u + "&brd_json=1", format: "raw" }];
  let fallo = "";
  for (const cuerpo of intentos) {
    const { ok, txt, info } = await pedir(cuerpo);
    const org = ok ? extraer(txt) : null;
    if (org) return org;
    if (!fallo) fallo = ok ? "Bright Data no devolvió JSON (¿la zona es SERP API?). Bright Data dice [" + info + "]: " + (vista(txt) || "(respuesta vacía)") : "Bright Data respondió " + info + ": " + vista(txt);
  }
  throw new Error(fallo);
}

// Devuelve el dominio limpio de una dirección, o "" si no sirve como web de negocio
function dominioDe(w) {
  try {
    w = String(w || "").trim();
    if (!w) return "";
    const d = new URL(/^https?:\/\//i.test(w) ? w : "https://" + w).hostname.replace(/^www\./, "").toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) || /^\d+(\.\d+)+$/.test(d)) return "";
    if (BLOQ.test(d) || BLOQ_TLD.test(d)) return "";
    return d;
  } catch { return ""; }
}

// Lee la web del propio negocio: portada, contacto y aviso legal
async function desdeWeb(dominio, empresa) {
  if (!dominio) return null;
  const claves = llano(empresa).split(/[^a-z0-9]+/).filter((p) => p.length > 3);
  const rutas = ["", "/contacto", "/contact", "/aviso-legal"];
  const paginas = await Promise.all(rutas.map(async (r) => {
    try {
      const x = await fetch("https://" + dominio + r, { signal: AbortSignal.timeout(6000), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0" } });
      return x.ok ? { url: x.url, t: (await x.text()).slice(0, 400000).replace(/&#64;|\[at\]|\(at\)/gi, "@") } : null;
    } catch { return null; }
  }));
  for (const p of paginas) {
    if (!p) continue;
    // Comprobación suave: la web debe nombrar alguna palabra del negocio (por si el dominio que dio Gemini era de otro)
    if (claves.length && !claves.some((k) => llano(p.t).includes(k))) continue;
    const hits = (p.t.match(RE) || []).map((s) => s.toLowerCase()).filter((e) => !BASURA.test(e));
    const e = hits.find((h) => h.endsWith("@" + dominio) || h.endsWith("." + dominio)) || hits.find((h) => GRATIS.test(h));
    if (e) return { email: e, pagina: p.url };
  }
  return null;
}

// Puntuación en vez de todo-o-nada. Se acepta desde 30 puntos.
//   100 correo del dominio del negocio
//    80 dominio que contiene el nombre y el resultado nombra el negocio entero
//    60 dominio que contiene parte del nombre
//    50 Gmail/Hotmail... en un resultado que nombra el negocio entero
//    30 Gmail/Hotmail... en un resultado que nombra parte del negocio
function elegir(resultados, empresa, dominio) {
  const claves = llano(empresa).split(/[^a-z0-9]+/).filter((p) => p.length > 3);
  let mejor = null, nota = 0;
  for (const x of resultados) {
    const txt = [x.title, x.description, ...(x.extensions || []).map((e) => e.text)].join(" ");
    const plano = llano(txt + " " + x.link);
    const todas = claves.length > 0 && claves.every((p) => plano.includes(p));
    const alguna = claves.some((p) => plano.includes(p));
    for (const m of txt.match(RE) || []) {
      const e = m.toLowerCase();
      if (BASURA.test(e)) continue;
      const d = e.split("@")[1];
      let pts = 0;
      if (dominio && (d === dominio || d.endsWith("." + dominio))) pts = 100;
      else if (claves.some((p) => d.includes(p))) pts = todas ? 80 : 60;
      else if (todas && GRATIS.test(e)) pts = 50;
      else if (alguna && GRATIS.test(e)) pts = 30;
      if (pts > nota) { nota = pts; mejor = { email: e, pagina: x.link }; }
    }
  }
  return nota >= 30 ? mejor : null;
}

// Búsqueda de correo con varios niveles de confianza (de más a menos fiable):
//   1) la web del negocio  2) Google vía Bright Data, con puntuación  3) opcional info@dominio (CORREO_SUPUESTO=1)
async function hallarCorreo(empresa, ciudad, web) {
  const dominio = dominioDe(web);
  let h = await desdeWeb(dominio, empresa);
  if (!h && hayBD()) h = elegir(await google(`"${empresa}" ${ciudad || ""} correo OR email OR contacto`), empresa, dominio);
  if (!h && process.env.CORREO_SUPUESTO === "1" && dominio) h = { email: "info@" + dominio, pagina: "" };
  return h;
}

module.exports = { hallarCorreo, RE, BASURA, GRATIS, BLOQ, llano, hayBD, google, dominioDe, desdeWeb, elegir };
