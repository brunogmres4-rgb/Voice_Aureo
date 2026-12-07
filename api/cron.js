// Trabajador autónomo por "ticks": cada llamada hace un trozo pequeño de trabajo y termina.
// Se le llama cada ~5 min desde un planificador externo (ver instrucciones) y así trabaja durante horas.
// Variables: DATABASE_URL, APP_TOKEN, GEMINI_API_KEY, CRON_SECRET (opcional), BASE_URL (opcional), GEMINI_MODEL (opcional)
// Nuevas, todas opcionales:
//   OPERADOR            nombre de la firma (por defecto Bruno)
//   MAX_ENVIOS_TICK     correos máximos por tick (por defecto 2)
//   MAX_PENDIENTES      tope de borradores esperando tu visto bueno (por defecto 30)
//   BUSQUEDA_CADA_H     horas entre búsquedas de la misma fuente (por defecto 4)
//   RESPUESTAS_CADA_MIN minutos entre lecturas de Gmail (por defecto 15)
//   VENTANA_INI/FIN     horas de Madrid en las que trabaja (por defecto 8 y 20)
// Con CRON_SECRET también vale /api/cron?s=CRON_SECRET (para planificadores que no permiten cabeceras)
const{sql,sqlb,SCHEMA}=require("./_neon.js"),{respuestas}=require("./_leer.js");
const num=(v,d)=>{const n=+v;return v!==undefined&&v!==""&&Number.isFinite(n)&&n>=0?n:d};
const GM=process.env.GEMINI_MODEL||"gemini-3.5-flash-lite",OP=process.env.OPERADOR||"Bruno",
MAX_ENVIOS=Math.floor(num(process.env.MAX_ENVIOS_TICK,2)),MAX_PEND=num(process.env.MAX_PENDIENTES,30),
BUSQ_MIN=Math.round(num(process.env.BUSQUEDA_CADA_H,4)*60),RESP_MIN=num(process.env.RESPUESTAS_CADA_MIN,15),
EM=/^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/,
BAJA="\n\n—\nSi prefieres no recibir más correos míos, responde BAJA y no volveré a escribirte.",
TD="(select count(*) from bandeja where estado='enviado' and (enviado at time zone 'Europe/Madrid')::date=(now() at time zone 'Europe/Madrid')::date)";
const reg=t=>sql("insert into registro(texto) values($1)",[t]);
const setCfg=(k,v)=>sql("insert into config(k,v) values($1,$2) on conflict(k) do update set v=excluded.v",[k,String(v)]);
const horaMadrid=()=>+new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Madrid",hour:"numeric",hourCycle:"h23"}).format(new Date());

// Cerrojo: evita que dos ticks se pisen y manden el mismo correo dos veces
async function bloquear(){const r=await sql("insert into config(k,v) values('lock',$1) on conflict(k) do update set v=excluded.v where config.v::bigint < $2::bigint returning k",[String(Date.now()),String(Date.now()-70000)]);return r.length>0}
const soltar=()=>sql("update config set v='0' where k='lock'").catch(()=>{});

async function gj(p,web){if(!process.env.GEMINI_API_KEY)throw new Error("Falta GEMINI_API_KEY en Vercel");
  const b={contents:[{role:"user",parts:[{text:p}]}],generationConfig:{maxOutputTokens:4096,...(web?{}:{responseMimeType:"application/json"})}};if(web)b.tools=[{google_search:{}}];
  const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GM}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
  if(!r.ok)throw new Error("Gemini respondió "+r.status);const j=await r.json(),t=(((j.candidates||[])[0]||{}).content||{parts:[]}).parts.filter(x=>!x.thought).map(x=>x.text||"").join(""),m=t.match(/[\[{][\s\S]*[\]}]/);
  if(!m)throw new Error("Gemini devolvió un formato inesperado");try{return JSON.parse(m[0])}catch(e){throw new Error("Gemini devolvió un formato inesperado")}}
async function redactar(p,tipo){
  const o=await gj(`Eres ${OP}, comercial que vende automatización con IA a pymes del sur de España (reserva online, recordatorios por WhatsApp, asistente que atiende llamadas, presupuestos y documentación automáticos). Escribe un correo en español, cercano y profesional, de ${tipo==="Correo inicial"?"primer contacto":tipo==="Seguimiento"?"seguimiento (el primero no tuvo respuesta; menciónalo sin presionar)":tipo==="Último aviso"?"cierre amable (último mensaje, sin presión)":tipo==="Reactivación"?"reactivación tras más de 60 días sin hablar: una pregunta sencilla o una idea basada solo en las notas, sin presión":"respuesta a alguien que mostró interés: propón una demostración de 20 minutos y pregunta qué día le encaja"}.
Datos del prospecto: empresa ${p.empresa}; contacto ${p.contacto||"desconocido"}; cargo ${p.cargo||"?"}; ciudad ${p.ciudad||"?"}; notas: ${p.nota||"ninguna"}.
Reglas: usa SOLO estos datos, no inventes reseñas, cifras, noticias ni casos de éxito; máximo 110 palabras; una sola pregunta final; empieza con "Hola, Nombre:" (o "Hola:" si no hay nombre); termina con "Un saludo,\n${OP}"; sin markdown.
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
async function correoWeb(x,ms,out){try{const r=await fetch(base()+"/api/correos",{method:"POST",headers:{"Content-Type":"application/json","x-app-token":process.env.APP_TOKEN||""},body:JSON.stringify({empresa:x.empresa,ciudad:x.ciudad,web:x.web}),signal:AbortSignal.timeout(ms)});
  const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.message||"respondió "+r.status);return j.email||""}catch(e){out.errores.push("Bright Data ("+String(x.empresa).slice(0,80)+"): "+e.message);return""}}
async function buscar(f,out,t0){
  await sql("update fuentes set ultima=now() where id=$1",[f.id]);
  const a=await gj(`Busca en Google hasta 6 negocios reales y activos para esta búsqueda: "${f.texto}". Incluye solo datos que figuren publicados en sus páginas; si un dato no aparece, déjalo vacío. No inventes nombres ni correos. Devuelve SOLO un array JSON de objetos con las claves empresa, contacto, cargo, ciudad, email, web (dirección de su página oficial, vacía si no la sabes), nota (una frase con un dato verificable del negocio).`,1);
  if(!Array.isArray(a))return;let n=0;
  const ms=32000-(Date.now()-t0);
  if(ms>4000)await Promise.all(a.slice(0,8).map(async x=>{if(!x||!x.empresa)return;const h=await correoWeb(x,ms,out);if(h)x.email=h}));
  for(const x of a.slice(0,8)){if(!x||!x.empresa)continue;const em=String(x.email||"").trim().toLowerCase(),s=v=>v?String(v).slice(0,200):null;
    const[p]=await sql("insert into prospectos(empresa,contacto,cargo,ciudad,email,nota,origen) values($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning *",[s(x.empresa),s(x.contacto),s(x.cargo),s(x.ciudad),EM.test(em)?em:null,s(x.nota),f.tipo]);
    if(p){n++;out.nuevos++}}
  // Los borradores de los prospectos nuevos los redactan los siguientes ticks (paso "sin borrador")
  await sql("update fuentes set hallazgos=hallazgos+$1 where id=$2",[n,f.id]);await reg(`Radar (automático): ${n} prospectos nuevos de «${f.texto}»`)}

module.exports=async(req,res)=>{
  const a=req.headers.authorization||"";
  const qs=(req.query&&req.query.s)||"";
  if(!((process.env.CRON_SECRET&&(a==="Bearer "+process.env.CRON_SECRET||qs===process.env.CRON_SECRET))||(process.env.APP_TOKEN&&req.headers["x-app-token"]===process.env.APP_TOKEN)))return res.status(401).json({error:"No autorizado"});
  // Ventana de trabajo (hora de Madrid): fuera de ella el tick no hace nada. Útil con disparadores 24 h como UptimeRobot.
  {const h0=horaMadrid(),ini=num(process.env.VENTANA_INI,8),fin=num(process.env.VENTANA_FIN,20);if(h0<ini||h0>=fin)return res.json({fuera:true})}
  const t0=Date.now(),vivo=()=>Date.now()-t0<40000,out={respuestas:0,enviados:0,borradores:0,nuevos:0,errores:[]};
  let tengo=false;
  try{
    await sqlb(SCHEMA);
    if(!(tengo=await bloquear()))return res.json({ocupado:true});
    const cfg=Object.fromEntries((await sql("select k,v from config")).map(x=>[x.k,x.v]));
    if(cfg.pausa==="1")return res.json({pausa:true});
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
    // 3a) Prospectos con correo que aún no tienen ningún borrador (antes se quedaban huérfanos)
    for(const p of await sql("select * from prospectos where etapa='Detectado' and email is not null and not exists(select 1 from bandeja b where b.prospecto_id=prospectos.id) order by afinidad desc,id limit 2")){
      if(!cupo())break;try{await redactar(p,"Correo inicial");out.borradores++}catch(e){out.errores.push(e.message);break}}
    // 3b) Seguimientos
    const seg=(await sql("select p.*,(select count(*) from bandeja b where b.prospecto_id=p.id and b.estado='enviado') n from prospectos p where p.etapa='Contactado' and p.email is not null and p.ultimo<now()-interval '3 days' and not exists(select 1 from bandeja b where b.prospecto_id=p.id and b.estado in('pendiente','pospuesto','aprobado')) limit 2")).filter(x=>+x.n<3);
    for(const p of seg){if(!cupo())break;try{await redactar(p,+p.n>1?"Último aviso":"Seguimiento");out.borradores++}catch(e){out.errores.push(e.message);break}}
    // 3c) Reactivación
    for(const p of await sql("select p.* from prospectos p where p.etapa='Contactado' and p.email is not null and p.ultimo<now()-interval '60 days' and not exists(select 1 from bandeja b where b.prospecto_id=p.id and (b.estado in('pendiente','pospuesto','aprobado') or b.tipo='Reactivación')) limit 1")){
      if(!cupo())break;try{await redactar(p,"Reactivación");out.borradores++}catch(e){out.errores.push(e.message);break}}

    if(h>=9&&h<19)try{await resumen(cfg)}catch(e){out.errores.push(e.message)}

    // 4) Radar: una fuente por tick, cuando le toque
    if(vivo()){const[f]=await sql("select * from fuentes where activa and tipo='Búsqueda web' and (ultima is null or ultima<now()-make_interval(mins=>$1::int)) order by ultima nulls first limit 1",[BUSQ_MIN]);
      if(f)try{await buscar(f,out,t0)}catch(e){out.errores.push(e.message)}}
    res.json({...out,ms:Date.now()-t0})
  }catch(e){res.status(500).json({error:e.message,...out})}
  finally{if(tengo)await soltar()}};
