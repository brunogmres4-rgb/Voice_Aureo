// POST /api/correos  { web }  ->  { email, pagina }
// Variables en Vercel: BRIGHTDATA_API_KEY, BRIGHTDATA_ZONE (zona Web Unlocker), APP_TOKEN

const RE = /[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const BASURA = /\.(png|jpe?g|gif|webp|svg|css|js)$|example\.|ejemplo|tudominio|dominio\.com|sentry|wixpress|^(no-?reply|privacy|privacidad|dpo|rgpd|abuse)@/i;
const GRATIS = /@(gmail|hotmail|outlook|yahoo|telefonica|movistar)\./;

async function bajar(url) {
  const r = await fetch("https://api.brightdata.com/request", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.BRIGHTDATA_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ zone: process.env.BRIGHTDATA_ZONE, url, format: "raw" }),
    signal: AbortSignal.timeout(18000),
  });
  if (r.status === 401 || r.status === 403) throw new Error("Bright Data rechaza la clave o la zona");
  const t = await r.text();
  if (!r.ok) throw new Error("Bright Data respondió " + r.status);
  return t;
}

// Solo correos que aparecen en la página: del propio dominio o de un proveedor habitual
function elegir(html, dominio) {
  const txt = html.replace(/&#64;|&commat;|%40/gi, "@");
  const todos = [...new Set((txt.match(RE) || []).map((e) => e.toLowerCase()))].filter((e) => !BASURA.test(e));
  const propios = todos.filter((e) => e.endsWith("@" + dominio) || e.endsWith("." + dominio));
  return propios[0] || todos.find((e) => GRATIS.test(e)) || null;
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

  let base;
  try {
    const w = String(req.body?.web || "").trim();
    base = new URL(/^https?:\/\//i.test(w) ? w : "https://" + w);
    if (!base.hostname.includes(".")) throw 0;
  } catch {
    return res.status(400).json({ message: "Web no válida" });
  }

  const dominio = base.hostname.replace(/^www\./, "");
  let fallo = null, leidas = 0;
  // Portada primero y, si no hay correo, las páginas de contacto
  for (const ruta of [base.href, new URL("/contacto", base).href, new URL("/aviso-legal", base).href]) {
    try {
      const email = elegir(await bajar(ruta), dominio);
      leidas++;
      if (email) return res.status(200).json({ email, pagina: ruta });
    } catch (e) {
      fallo = e.message;
      if (/clave o la zona/.test(fallo)) break;
    }
  }
  if (!leidas) return res.status(502).json({ message: fallo || "No se pudo leer la web" });
  return res.status(200).json({ email: null });
};
module.exports.config = { maxDuration: 60 };
