// POST /api/correos  { empresa, ciudad, web }  ->  { email, pagina }
// Orden de búsqueda (de más a menos fiable):
//   1) la propia web del negocio (portada, /contacto, /contact, /aviso-legal)  -> no gasta Bright Data
//   2) resultados de Google vía Bright Data, con puntuación (no todo o nada)
//   3) opcional: info@dominio si CORREO_SUPUESTO=1 y se conoce la web
// Variables en Vercel: APP_TOKEN (obligatoria); BRIGHTDATA_API_KEY y BRIGHTDATA_ZONE (opcionales: sin ellas solo se lee la web); CORREO_SUPUESTO (opcional)
const { hallarCorreo } = require("./_web.js");

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ message: "Usa POST" });
  if (!process.env.APP_TOKEN || req.headers["x-app-token"] !== process.env.APP_TOKEN)
    return res.status(401).json({ message: "Token no válido" });

  const empresa = String(req.body?.empresa || "").slice(0, 120).trim(), ciudad = String(req.body?.ciudad || "").slice(0, 60).trim();
  if (!empresa) return res.status(400).json({ message: "Falta la empresa" });

  try {
    const hallado = await hallarCorreo(empresa, ciudad, req.body?.web);
    return res.status(200).json(hallado || { email: null });
  } catch (e) {
    return res.status(502).json({ message: e.message });
  }
};
module.exports.config = { maxDuration: 60 };
