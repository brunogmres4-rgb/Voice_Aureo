// Trabajador autónomo por "ticks": cada llamada hace un trozo pequeño de trabajo y termina.
// Se le llama cada ~5 min desde un planificador externo (ver instrucciones) y así trabaja durante horas.
// Variables: DATABASE_URL, APP_TOKEN, GEMINI_API_KEY, CRON_SECRET (opcional), BASE_URL (opcional), GEMINI_MODEL (opcional)
// Opcionales:
//   OPERADOR            nombre de la firma (por defecto Bruno)
//   MAX_ENVIOS_TICK     correos máximos por tick (por defecto 2)
//   MAX_PENDIENTES      tope de borradores esperando tu visto bueno (por defecto 30)
//   BUSQUEDA_CADA_H     horas entre búsquedas de la misma fuente (por defecto 4)
//   RESPUESTAS_CADA_MIN minutos entre lecturas de Gmail (por defecto 15)
//   VENTANA_INI/FIN     horas de Madrid en las que trabaja (por defecto 8 y 20)
// Nuevas:
//   (Ajustes de la app) servicio, descripción, sectores y reglas de redacción se leen de config.perfil; la firma (OPERADOR) y la zona (ZONA) salen de estas variables
//   ZONA                zona de trabajo para las fuentes automáticas (por defecto Campo de Gibraltar y provincia de Cádiz)
//   FUENTES_MAX         máximo de fuentes de búsqueda activas (por defecto 25)
//   BRIGHTDATA_API_KEY/ZONE  opcionales: sin ellas solo se lee la web del negocio
//   TICK_MS             presupuesto de tiempo de cada tick en ms (por defecto 22000; cron-job.org corta a los 30 s)
//   STOCK_MIN           si hay menos prospectos listos para redactar que esto, el radar busca más a menudo (por defecto 4)
// Con CRON_SECRET también vale /api/cron?s=CRON_SECRET (para planificadores que no permiten cabeceras)
const{sql,sqlb,SCHEMA}=require("./_neon.js"),{respuestas}=require("./_leer.js"),{hallarCorreo}=require("./_web.js");
const num=(v,d)=>{const n=+v;return v!==undefined&&v!==""&&Number.isFinite(n)&&n>=0?n:d};
const GM=process.env.GEMINI_MODEL||"gemini-3.5-flash-lite",OP=process.env.OPERADOR||"Bruno",
MAX_ENVIOS=Math.floor(num(process.env.MAX_ENVIOS_TICK,2)),MAX_PEND=num(process.env.MAX_PENDIENTES,30),
BUSQ_MIN=Math.round(num(process.env.BUSQUEDA_CADA_H,4)*60),RESP_MIN=num(process.env.RESPUESTAS_CADA_MIN,15),
STOCK_MIN=num(process.env.STOCK_MIN,4),TICK=num(process.env.TICK_MS,22000),
EM=/^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/,
BAJA="\n\n—\nSi prefieres no recibir más correos míos, responde BAJA y no volveré a escribirte.",
TD="(select count(*) from bandeja where estado='enviado' and (enviado at time zone 'Europe/Madrid')::date=(now() at time zone 'Europe/Madrid')::date)";
// Perfil personalizado: lo escribe la app (Ajustes) en config.perfil y se lee en cada tick
let PF={};
const perfil=cfg=>{try{const o=JSON.parse(cfg.perfil||"{}");return o&&typeof o==="object"?o:{}}catch(e){return{}}},
nom=()=>OP,
zona=()=>process.env.ZONA||"Campo de Gibraltar y provincia de Cádiz",
serv=()=>PF.n?PF.n+(PF.d?" ("+PF.d+")":""):"automatización con IA (reserva online, recordatorios por WhatsApp, asistente que atiende llamadas, presupuestos y documentación automáticos)",
reglasTxt=()=>Array.isArray(PF.r)&&PF.r.length?" Reglas adicionales del usuario (cúmplelas siempre): "+PF.r.join("; ")+".":"";
const reg=t=>sql("insert into registro(texto) values($1)",[t]);
const setCfg=(k,v)=>sql("insert into config(k,v) values($1,$2) on conflict(k) do update set v=excluded.v",[k,String(v)]);
const horaMadrid=()=>+new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Madrid",hour:"numeric",hourCycle:"h23"}).format(new Date());

// Cerrojo: evita que dos ticks se pisen y manden el mismo correo dos veces
async function bloquear(){const r=await sql("insert into config(k,v) values('lock',$1) on conflict(k) do update set v=excluded.v where config.v::bigint < $2::bigint returning k",[String(Date.now()),String(Date.now()-70000)]);return r.length>0}
const soltar=()=>sql("update config set v='0' where k='lock'").catch(()=>{});

async function gj(p){if(!process.env.GEMINI_API_KEY)throw new Error("Falta GEMINI_API_KEY en Vercel");
  const b={contents:[{role:"user",parts:[{text:p}]}],generationConfig:{maxOutputTokens:4096,responseMimeType:"application/json"}};
  const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GM}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b),signal:AbortSignal.timeout(12000)});
  if(!r.ok)throw new Error("Gemini respondió "+r.status);const j=await r.json(),t=(((j.candidates||[])[0]||{}).content||{parts:[]}).parts.filter(x=>!x.thought).map(x=>x.text||"").join(""),m=t.match(/[\[{][\s\S]*[\]}]/);
  if(!m)throw new Error("Gemini devolvió un formato inesperado");try{return JSON.parse(m[0])}catch(e){throw new Error("Gemini devolvió un formato inesperado")}}
async function redactar(p,tipo){
  const o=await gj(`Eres ${nom()}, comercial que vende ${serv()} a pymes (zona: ${zona()}). Escribe un correo en español, cercano y profesional, de ${tipo==="Correo inicial"?"primer contacto":tipo==="Seguimiento"?"seguimiento (el primero no tuvo respuesta; menciónalo sin presionar)":tipo==="Último aviso"?"cierre amable (último mensaje, sin presión)":tipo==="Reactivación"?"reactivación tras más de 60 días sin hablar: una pregunta sencilla o una idea basada solo en las notas, sin presión":"respuesta a alguien que mostró interés: propón una demostración de 20 minutos y pregunta qué día le encaja"}.
Datos del prospecto: empresa ${p.empresa}; contacto ${p.contacto||"desconocido"}; cargo ${p.cargo||"?"}; ciudad ${p.ciudad||"?"}; notas: ${p.nota||"ninguna"}.
Reglas: usa SOLO estos datos, no inventes reseñas, cifras, noticias ni casos de éxito; máximo 110 palabras; una sola pregunta final; empieza con "Hola, Nombre:" (o "Hola:" si no hay nombre); termina con "Un saludo,\n${nom()}"; sin markdown.${reglasTxt()}
Devuelve SOLO JSON: {"a":"asunto breve","c":"cuerpo completo","e":["hasta 3 motivos de por qué este mensaje, basados en los datos"],"s":afinidad entera entre 40 y 99}`);
  const c=String(o.c||"").trim();if(!c)throw new Error("Gemini no devolvió el borrador");
  await sql("insert into bandeja(prospecto_id,tipo,asunto,cuerpo,evidencias) values($1,$2,$3,$4,$5)",[p.id,tipo,String(o.a||"Una idea para "+p.empresa).replace(/\s+/g," ").trim().slice(0,150),c+BAJA,JSON.stringify((Array.isArray(o.e)?o.e:[]).slice(0,3).map(String))]);
  await sql("update prospectos set afinidad=$1 where id=$2",[Math.max(40,Math.min(99,Math.round(+o.s||70))),p.id])}
const base=()=>process.env.BASE_URL||"https://"+process.env.VERCEL_PROJECT_PRODUCTION_URL;
async function enviar(para,asunto,texto){const r=await fetch(base()+"/api/gmail",{method:"POST",headers:{"Content-Type":"application/json","x-app-token":process.env.APP_TOKEN||""},body:JSON.stringify({para,asunto,texto})});
  if(!r.ok){const j=await r.json().catch(()=>({}));const e=new Error(j.error||"Gmail respondió "+r.status);e.status=r.status;throw e}}
async function mandar(b){await enviar(b.email,b.asunto,b.cuerpo);
  await sql("update bandeja set estado='enviado',enviado=now() where id=$1",[b.id]);
  await sql("update prospectos set etapa=case when etapa='Detectado' then 'Contactado' else etapa end,ultimo=now() where id=$1",[b.prospecto_id])}
const cupos=async email=>(await sql(`select ${TD} d,(select count(*) from bandeja b join prospectos p on p.id=b.prospecto_id where b.estado='enviado' and b.enviado>now()-interval '7 days' and lower(split_part(p.email,'@',2))=$1) w`,[email.split("@")[1].toLowerCase()]))[0];

async function revisarRespuestas(out){
  const ps=await sql("select id,email,empresa,contacto,cargo,ciudad,nota from prospectos where email is not null and ultimo is not null and etapa in('Contactado','Detectado','Respondió') order by ultimo desc limit 40");
  if(!ps.length)return;const ms=await respuestas(ps.map(p=>p.email));if(!ms)return;
  const vistos=new Set((await sql("select id from leidos")).map(x=>x.id));
  for(const m of ms){if(vistos.has(m.id))continue;const p=ps.find(x=>x.email.toLowerCase()===m.de);if(!p)continue;
    const c=await gj(`Clasifica esta respuesta a un correo comercial. Asunto: ${m.asunto}\nTexto: ${m.texto}\nDevuelve SOLO JSON {"t":"interes"|"baja"|"rechazo"|"automatica"|"otro","r":"resumen de máximo 12 palabras"}`);
    await sql("insert into leidos(id) values($1) on conflict do nothing",[m.id]);
    const t=String(c.t||"otro");if(t==="automatica")continue;const baja=t==="baja"||t==="rechazo";
    await sql("update prospectos set etapa=$1 where id=$2",[baja?"Baja":"Respondió",p.id]);
    await sql("update bandeja set estado='descartado' where prospecto_id=$1 and estado in('pendiente','pospuesto','aprobado')",[p.id]);
    await reg(`Respuesta de ${p.empresa} (${t}): ${String(c.r||"").slice(0,120)}`);out.respuestas++;
    if(t==="interes")await redactar(p,"Respuesta")}}
async function resumen(cfg){const to=process.env.OWNER_EMAIL,hoy=new Date().toLocaleDateString("sv-SE",{timeZone:"Europe/Madrid"});if(!to||cfg.resumen===hoy)return;
  const[c]=await sql("select (select count(*) from bandeja where estado='pendiente') pend,(select count(*) from bandeja where estado='enviado' and enviado>now()-interval '24 hours') env,(select count(*) from prospectos where creado>now()-interval '24 hours') nue"),
  rs=await sql("select texto from registro where texto like 'Respuesta de %' and hora>now()-interval '24 hours' order by id desc limit 10");
  if(!(+c.pend||+c.env||+c.nue||rs.length))return;
  await enviar(to,"Resumen del operador",`Buenos días:\n\nEsperan tu visto bueno: ${c.pend}\nCorreos enviados en 24 h: ${c.env}\nProspectos nuevos: ${c.nue}\nRespuestas recibidas: ${rs.length}${rs.length?"\n\n"+rs.map(r=>"· "+r.texto).join("\n"):""}${process.env.APP_URL?"\n\nRevisa la bandeja: "+process.env.APP_URL:""}`);
  await setCfg("resumen",hoy)}
// Busca el correo directamente (sin pasar por HTTP); nunca lanza. Devuelve "" si no hay correo y null si la búsqueda falló
async function correoWeb(x,ms,out){try{const h=await Promise.race([hallarCorreo(x.empresa,x.ciudad,x.web),new Promise((_,no)=>setTimeout(()=>no(new Error("tardó demasiado")),ms))]);return h&&h.email||""}
  catch(e){out.errores.push("Correo ("+String(x.empresa).slice(0,80)+"): "+e.message);return null}}

// Radar: Gemini propone negocios de memoria (sin buscador); Bright Data intenta completar el correo.
// Nadie se descarta por no encontrar correo: entra igualmente y el paso 3d lo reintenta.
async function buscar(f,out,t0){
  await sql("update fuentes set ultima=now(),busquedas=busquedas+1 where id=$1",[f.id]);
  const ya=(await sql("select empresa from prospectos order by id desc limit 60")).map(x=>x.empresa).join(" | ");
  const a=await gj(`Búsqueda: «${f.texto}». Nombra hasta 6 negocios reales de esa zona y sector que conozcas. No inventes nombres; si no conoces suficientes, devuelve menos. Evita estos, que ya tengo: ${ya||"ninguno"}. NO des correos electrónicos. Pon la web oficial solo si la sabes; si no, vacía. En "nota" escribe solo el tipo de negocio y su servicio principal, sin cifras, opiniones ni noticias.
Devuelve SOLO un array JSON de objetos con las claves empresa, contacto, cargo, ciudad, web, nota.`);
  if(!Array.isArray(a))return;const xs=a.filter(x=>x&&x.empresa).slice(0,8);let n=0;
  const ms=Math.max(4000,Math.min(TICK-(Date.now()-t0)-3000,14000));
  const hall=await Promise.all(xs.map(x=>correoWeb(x,ms,out)));
  for(let k=0;k<xs.length;k++){const x=xs[k],em=String(hall[k]||"").trim().toLowerCase(),s=v=>v?String(v).slice(0,200):null;
    const[p]=await sql("insert into prospectos(empresa,contacto,cargo,ciudad,email,nota,origen,web) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning *",[s(x.empresa),s(x.contacto),s(x.cargo),s(x.ciudad),EM.test(em)?em:null,s(x.nota),f.tipo,s(x.web)]);
    if(p){n++;out.nuevos++}}
  // Los borradores de los prospectos nuevos los redactan los siguientes ticks; los que no tienen correo los reintenta el paso 3d
  await sql("update fuentes set hallazgos=hallazgos+$1 where id=$2",[n,f.id]);await reg(`Radar (automático): ${n} prospectos nuevos de «${f.texto}»`)}

// Cada 6 h: retira fuentes automáticas que no rinden y pide a Gemini consultas nuevas
async function ampliarRadar(cfg){
  // Si cambiaste tu servicio o sectores en Ajustes, se generan fuentes nuevas sin esperar las 6 h
  const cambio=!!cfg.perfil&&cfg.perfil!==cfg.perfil_visto;
  if(!cambio&&Date.now()-(+cfg.fuentes_ts||0)<6*3600000)return;
  if(cambio)await setCfg("perfil_visto",cfg.perfil);
  await setCfg("fuentes_ts",Date.now());
  await sql("update fuentes set activa=false where activa and frec='automática' and tipo='Búsqueda web' and busquedas>=4 and hallazgos<=1");
  const act=+(await sql("select count(*) n from fuentes where activa and tipo='Búsqueda web'"))[0].n,max=num(process.env.FUENTES_MAX,25);
  if(act>=max)return;
  const ex=(await sql("select texto from fuentes order by id desc limit 80")).map(x=>x.texto);
  const a=await gj(`Eres ${nom()}, comercial que vende ${serv()} a pymes. Zona principal: ${zona()}.${PF.t?" Sectores que el usuario quiere trabajar (priorízalos): "+PF.t+".":""}
Propón ${Math.min(5,max-act)} búsquedas de Google NUEVAS para encontrar negocios locales que se beneficien de esto${PF.t?"":" (clínicas, peluquerías, talleres, gestorías, academias, inmobiliarias, hoteles pequeños, restaurantes, etc.)"}. Mezcla sectores y municipios; si la zona principal ya está muy cubierta, amplía a municipios vecinos de esa zona.
Formato de cada búsqueda: "sector + municipio" (ej. "clínicas dentales San Roque"), pensada para que Google devuelva las webs de negocios concretos y no directorios. No repitas ni parafrasees estas ya existentes: ${ex.join(" | ")||"ninguna"}.
Devuelve SOLO un array JSON de strings.`);
  if(!Array.isArray(a))return;const vistas=new Set(ex.map(x=>String(x).toLowerCase()));let n=0;
  for(const t of a.slice(0,5)){const s=String(t||"").replace(/\s+/g," ").trim().slice(0,120);if(s.length<6||vistas.has(s.toLowerCase()))continue;
    await sql("insert into fuentes(tipo,texto,frec) values('Búsqueda web',$1,'automática')",[s]);vistas.add(s.toLowerCase());n++}
  if(n)await reg(`Radar (automático): ${n} fuentes nuevas añadidas`)}

module.exports=async(req,res)=>{
  const a=req.headers.authorization||"";
  const qs=(req.query&&req.query.s)||"";
  if(!((process.env.CRON_SECRET&&(a==="Bearer "+process.env.CRON_SECRET||qs===process.env.CRON_SECRET))||(process.env.APP_TOKEN&&req.headers["x-app-token"]===process.env.APP_TOKEN)))return res.status(401).json({error:"No autorizado"});
  // Ventana de trabajo (hora de Madrid): fuera de ella el tick no hace nada. Útil con disparadores 24 h como UptimeRobot.
  {const h0=horaMadrid(),ini=num(process.env.VENTANA_INI,8),fin=num(process.env.VENTANA_FIN,20);if(h0<ini||h0>=fin)return res.json({fuera:true})}
  const t0=Date.now(),vivo=()=>Date.now()-t0<TICK,resta=()=>TICK-(Date.now()-t0),out={respuestas:0,enviados:0,borradores:0,nuevos:0,errores:[]};
  let tengo=false;
  try{
    await sqlb(SCHEMA);
    if(!(tengo=await bloquear()))return res.json({ocupado:true});
    const cfg=Object.fromEntries((await sql("select k,v from config")).map(x=>[x.k,x.v]));
    if(cfg.pausa==="1")return res.json({pausa:true});
    PF=perfil(cfg);
    const h=horaMadrid();

    // 1) Respuestas (como mucho cada RESP_MIN minutos)
    if(Date.now()-(+cfg.resp_ts||0)>RESP_MIN*60000){
      try{await revisarRespuestas(out)}catch(e){out.errores.push(e.message)}
      await setCfg("resp_ts",Date.now())}

    // 2) Envíos: pocos por tick para repartirlos a lo largo del día
    if(h>=9&&h<19){
      const q=await sql("select b.*,p.email from bandeja b join prospectos p on p.id=b.prospecto_id where p.etapa<>'Baja' and p.email is not null and (b.estado='aprobado' or ($1::text='aut' and b.estado='pendiente' and b.tipo in('Seguimiento','Último aviso'))) order by b.id limit 15",[cfg.modo||"man"]);
      for(const b of q){if(out.enviados>=MAX_ENVIOS||!vivo())break;
        const c=await cupos(b.email);if(+c.d>=80)break;if(+c.w>=12)continue;
        try{await mandar(b);out.enviados++;await reg("Enviado a "+b.email+(b.estado==="aprobado"?"":" (automático)"))}
        catch(e){out.errores.push(e.message);
          if(e.status===400){await sql("update bandeja set estado='fallido' where id=$1",[b.id]);await reg(`No se pudo enviar a ${b.email}: ${e.message}`);continue}
          break}}}

    // 3) Borradores (respetando el tope de pendientes para no saturarte la bandeja)
    const pend=+(await sql("select count(*) n from bandeja where estado='pendiente'"))[0].n,cupo=()=>vivo()&&pend+out.borradores<MAX_PEND;
    // 3a) Prospectos con correo que aún no tienen ningún borrador
    for(const p of await sql("select * from prospectos where etapa='Detectado' and email is not null and not exists(select 1 from bandeja b where b.prospecto_id=prospectos.id) order by afinidad desc,id limit 2")){
      if(!cupo())break;try{await redactar(p,"Correo inicial");out.borradores++}catch(e){out.errores.push(e.message);break}}
    // 3b) Seguimientos
    const seg=(await sql("select p.*,(select count(*) from bandeja b where b.prospecto_id=p.id and b.estado='enviado') n from prospectos p where p.etapa='Contactado' and p.email is not null and p.ultimo<now()-interval '3 days' and not exists(select 1 from bandeja b where b.prospecto_id=p.id and b.estado in('pendiente','pospuesto','aprobado')) limit 2")).filter(x=>+x.n<3);
    for(const p of seg){if(!cupo())break;try{await redactar(p,+p.n>1?"Último aviso":"Seguimiento");out.borradores++}catch(e){out.errores.push(e.message);break}}
    // 3c) Reactivación
    for(const p of await sql("select p.* from prospectos p where p.etapa='Contactado' and p.email is not null and p.ultimo<now()-interval '60 days' and not exists(select 1 from bandeja b where b.prospecto_id=p.id and (b.estado in('pendiente','pospuesto','aprobado') or b.tipo='Reactivación')) limit 1")){
      if(!cupo())break;try{await redactar(p,"Reactivación");out.borradores++}catch(e){out.errores.push(e.message);break}}
    // 3d) Buscar correo a prospectos que no lo tienen (máx. 3 intentos cada uno)
    if(resta()>10000){const sc=await sql("select * from prospectos where etapa='Detectado' and email is null and intentos<3 order by intentos,id limit 2");
      await Promise.all(sc.map(async p=>{const h2=await correoWeb(p,Math.min(15000,resta()-3000),out);if(h2===null)return; // la búsqueda falló (p. ej. Bright Data mal configurado): no cuenta como intento
        const em=String(h2||"").trim().toLowerCase();
        try{await sql("update prospectos set intentos=intentos+1,email=coalesce($1,email) where id=$2",[EM.test(em)?em:null,p.id])}
        catch(e){await sql("update prospectos set intentos=intentos+1 where id=$1",[p.id]).catch(()=>{})} // correo ya usado por otro prospecto
      }))}

    if(h>=9&&h<19)try{await resumen(cfg)}catch(e){out.errores.push(e.message)}

    // 4) Radar: una fuente por tick. Si hay poco stock de prospectos listos, busca más a menudo (cada 20 min por fuente)
    if(resta()>9000)try{await ampliarRadar(cfg)}catch(e){out.errores.push(e.message)}
    if(resta()>9000){
      const stock=+(await sql("select count(*) n from prospectos p where etapa='Detectado' and email is not null and not exists(select 1 from bandeja b where b.prospecto_id=p.id)"))[0].n;
      const min=stock<STOCK_MIN&&pend<MAX_PEND?20:BUSQ_MIN;
      const[f]=await sql("select * from fuentes where activa and tipo='Búsqueda web' and (ultima is null or ultima<now()-make_interval(mins=>$1::int)) order by ultima nulls first limit 1",[min]);
      if(f)try{await buscar(f,out,t0)}catch(e){out.errores.push(e.message)}}
    res.json({...out,ms:Date.now()-t0})
  }catch(e){res.status(500).json({error:e.message,...out})}
  finally{if(tengo)await soltar()}};
module.exports.config={maxDuration:60};
