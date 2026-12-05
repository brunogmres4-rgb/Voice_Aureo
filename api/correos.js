// POST /api/correos  { empresa, ciudad, web }  ->  { email, pagina }
// Variables en Vercel: BRIGHTDATA_API_KEY, BRIGHTDATA_ZONE (zona SERP API), APP_TOKEN

const RE = /[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const BASURA = /\.(png|jpe?g|gif|webp|svg|css|js)$|example\.|ejemplo|tudominio|dominio\.com|sentry|wixpress|^(no-?reply|privacy|privacidad|dpo|rgpd|abuse)@/i;
const GRATIS = /@(gmail|hotmail|outlook|yahoo|telefonica|movistar)\./;

async function google(q) {
  const r = await fetch("https://api.brightdata.com/request", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.BRIGHTDATA_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE, format: "raw",
      url: "https://www.google.com/search?q=" + encodeURIComponent(q) + "&hl=es&gl=es&brd_json=1" }),
    signal: AbortSignal.timeout(25000),
  });
  if (r.status === 401 || r.status === 403) throw new Error("Bright Data rechaza la clave o la zona");
  if (!r.ok) throw new Error("Bright Data respondió " + r.status);
  try { return (await r.json()).organic || []; } catch { throw new Error("Bright Data no devolvió resultados legibles (¿la zona es SERP API?)"); }
}

const llano = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Solo correos que aparecen en los resultados: del dominio del negocio, o de un resultado que lo nombre
function elegir(resultados, empresa, dominio) {
  const claves = llano(empresa).split(/[^a-z0-9]+/).filter((p) => p.length > 3);
  let segundo = null;
  for (const x of resultados) {
    const txt = [x.title, x.description, ...(x.extensions || []).map((e) => e.text)].join(" ");
    const nombra = claves.length > 0 && claves.every((p) => llano(txt + " " + x.link).includes(p));
    for (const m of txt.match(RE) || []) {
      const e = m.toLowerCase();
      if (BASURA.test(e)) continue;
      if (dominio && e.endsWith("@" + dominio)) return { email: e, pagina: x.link };
      if (!segundo && nombra && (GRATIS.test(e) || claves.some((p) => e.split("@")[1].includes(p)))) segundo = { email: e, pagina: x.link };
    }
  }
  return segundo;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ message: "Usa POST" });
  if (!process.env.APP_TOKEN || req.headers["x-app-token"] !== process.env.APP_TOKEN)
    return res.status(401).json({ message: "Token no válido" });
  if (!process.env.BRIGHTDATA_API_KEY || !process.env.BRIGHTDATA_ZONE)
    return res.status(500).json({ message: "Faltan BRIGHTDATA_API_KEY o BRIGHTDATA_ZONE en Vercel" });

  const empresa = String(req.body?.empresa || "").slice(0, 120).trim(), ciudad = String(req.body?.ciudad || "").slice(0, 60).trim();
  if (!empresa) return res.status(400).json({ message: "Falta la empresa" });
  let dominio = "";
  try {
    const w = String(req.body?.web || "").trim();
    if (w) dominio = new URL(/^https?:\/\//i.test(w) ? w : "https://" + w).hostname.replace(/^www\./, "");
  } catch {}

  try {
    const hallado = elegir(await google(`"${empresa}" ${ciudad} correo OR email OR contacto`), empresa, dominio);
    return res.status(200).json(hallado || { email: null });
  } catch (e) {
    return res.status(502).json({ message: e.message });
  }
};
module.exports.config = { maxDuration: 60 };
