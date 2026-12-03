// ─────────────────────────────────────────────────────────────
//  Composición de cartera de un fondo (GET /api/cartera/:cafci).
//
//  DE DÓNDE SALE
//    La planilla diaria NO trae la cartera (ninguna de sus 50 claves la
//    incluye), así que se baja de la ficha pública del sitio de estadísticas
//    de CAFCI:  https://estadisticas.cafci.org.ar/fondos/{idFondo}?clase={código CAFCI}
//    Ahí la torta viene como JSON dentro de un atributo del <canvas>:
//
//      <div class="valores">Valores al 30/10/2026</div>
//      <canvas data-controller="pie-chart"
//              data-pie-chart-items-value="[{&quot;nombre&quot;:&quot;Pzo Fi $ Bco Nacion&quot;,&quot;porcentaje&quot;:11.9}, …]">
//
//    El sitio NO es una SPA: el HTML llega armado, así que alcanza con
//    desescapar el atributo y parsearlo como JSON (no hace falta un navegador
//    headless ni un parser de HTML).
//
//  ESTRATEGIA (a pedido: sólo los fondos que se consultan, no los 4.400)
//    1. Caché en memoria (24 h)  → responde al instante.
//    2. Tabla `cartera_fondos`   → sobrevive a los reinicios de Render y evita
//       volver a scrapear la ficha. Se refresca sola pasados 7 días.
//    3. Scrape de la ficha       → guarda en la tabla y responde.
//
//    La cartera es MENSUAL (CAFCI la publica con ~1 mes de rezago: la ficha del
//    27/11/2026 traía "Valores al 30/10/2026"), así que 7 días de caché dejan el
//    dato a lo sumo una semana viejo y casi no generan pedidos.
//
//  Los DOS ids que arma la URL salen de lugares distintos: el código CAFCI es el
//  de la planilla y el idFondo sale del catálogo `consulta-de-fondos.json`, que ya
//  mantiene al día lib/ids.js con la descarga diaria.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { normalizarCafci } = require("./serie");
const { obtenerMapa } = require("./ids");

const CARTERA_BASE = "https://estadisticas.cafci.org.ar/fondos";
// El sitio bloquea con 403 los requests sin User-Agent de navegador (mismo caso que lib/ids.js).
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIMEOUT_MS = 30 * 1000;

const TTL_MEMORIA_MS = 24 * 60 * 60 * 1000; // 24 h
const TTL_TABLA_MS = 7 * 24 * 60 * 60 * 1000; // 7 días: la cartera se publica una vez por mes
const TTL_SIN_DATOS_MS = 6 * 60 * 60 * 1000; // 6 h: el fondo no publica cartera, no insistir
// Si la tabla todavía no existe (el DDL se corre a mano), no se reintenta en cada request.
const ESPERA_TABLA_MS = 60 * 60 * 1000;

const cache = new Map(); // cafci -> { ts, ttl, resultado }
const enVuelo = new Map(); // cafci -> Promise en curso (dedup de pedidos simultáneos)
let tablaAusente = 0; // ts del último "la tabla no existe"

// URL de la ficha. Van los DOS ids: el del fondo padre y el código CAFCI como clase.
// OJO: los ids colisionan entre sí (el fondo 1856 es BAVSA, pero el CAFCI 1856 es Premier
// Performance), así que armar la URL con un solo id devuelve OTRO fondo o un 404. Además
// ?clase= se IGNORA si la clase no pertenece a ese fondo padre (devuelve la primera).
function urlFicha(idFondo, cafci) {
  return `${CARTERA_BASE}/${idFondo}?clase=${cafci}`;
}

// Nombre de entidad HTML → carácter. Sólo los que aparecen en estas fichas.
const ENTIDADES = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };

// String.fromCodePoint tira con un código inválido (ej. &#999999999;): se descarta.
function desdeCodigo(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

// Desescapa las entidades del atributo. El JSON viene con las comillas como &quot;
// (y los nombres pueden traer &amp;, &#39; o acentos numéricos).
function desescaparHtml(texto) {
  return String(texto)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => desdeCodigo(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => desdeCodigo(Number(dec)))
    .replace(/&([a-z]+);/gi, (todo, nombre) => ENTIDADES[nombre.toLowerCase()] ?? todo)
    // &amp; va AL FINAL: si fuera antes, "&amp;quot;" quedaría en "&quot;" y ya no se desescaparía.
    .replace(/&amp;/g, "&");
}

// "30/10/2026" (como lo publica CAFCI) → "2026-10-30" (ISO, igual que el resto de la API).
function normalizarFecha(valor) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(valor ?? "").trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

// Extrae { fecha, items } del HTML de la ficha. Puro: se testea sin red.
// items = [] cuando la ficha no publica la cartera (hay fondos sin ese bloque) o
// cuando el atributo no se puede parsear. Se respeta el orden que manda CAFCI
// (viene de mayor a menor, con "Resto de Activos" al final).
function parsearCartera(html) {
  const texto = String(html ?? "");
  const fecha = normalizarFecha(/<div class="valores">\s*Valores al ([^<]+?)<\/div>/.exec(texto)?.[1]);

  const bruto = /data-pie-chart-items-value="([^"]*)"/.exec(texto)?.[1];
  if (!bruto) return { fecha, items: [] };

  let crudos;
  try {
    crudos = JSON.parse(desescaparHtml(bruto));
  } catch {
    return { fecha, items: [] };
  }
  if (!Array.isArray(crudos)) return { fecha, items: [] };

  const items = [];
  for (const c of crudos) {
    const nombre = typeof c?.nombre === "string" ? c.nombre.trim() : "";
    const porcentaje = Number(c?.porcentaje);
    if (!nombre || !Number.isFinite(porcentaje)) continue;
    items.push({ nombre, porcentaje });
  }
  return { fecha, items };
}

// Respuesta del endpoint. `total` es la cantidad de activos (igual que en la serie,
// donde es la cantidad de puntos) y `porcentajeTotal` la suma: sirve para ver de un
// vistazo si la cartera cierra en 100.
function armarRespuesta(cafci, fecha, items) {
  const suma = items.reduce((s, it) => s + it.porcentaje, 0);
  return { cafci, fecha, items, total: items.length, porcentajeTotal: Math.round(suma * 100) / 100 };
}

async function descargarCartera(idFondo, cafci) {
  const res = await axios.get(urlFicha(idFondo, cafci), {
    headers: { "User-Agent": UA, Accept: "text/html" },
    responseType: "text",
    timeout: TIMEOUT_MS,
    validateStatus: () => true,
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status} al bajar la ficha de CAFCI`);
  return parsearCartera(res.data);
}

// Lectura de la tabla. Si no existe (el DDL no se corrió) se anota para no volver a
// consultarla en cada request, y se sigue por el camino del scrape.
async function leerFila(supabase, cafci) {
  if (Date.now() - tablaAusente < ESPERA_TABLA_MS) return null;
  const { data, error } = await supabase.from("cartera_fondos").select("fecha_cartera, items, actualizado").eq("cafci", cafci).maybeSingle();
  if (error) {
    tablaAusente = Date.now();
    console.warn("cartera: no se pudo leer la tabla cartera_fondos:", error.message);
    return null;
  }
  return data;
}

// Que falle el guardado no debe romper la respuesta: el dato ya está y el próximo
// pedido simplemente vuelve a scrapear.
async function guardarFila(supabase, cafci, fecha, items) {
  const { error } = await supabase
    .from("cartera_fondos")
    .upsert({ cafci, fecha_cartera: fecha, items, actualizado: new Date().toISOString() }, { onConflict: "cafci" });
  if (error) console.warn("cartera: no se pudo guardar en cartera_fondos:", error.message);
}

async function calcularCartera(supabase, cafci) {
  // 1. Tabla: sobrevive a los reinicios de Render (la memoria se pierde).
  const fila = await leerFila(supabase, cafci);
  const guardados = Array.isArray(fila?.items) ? fila.items : [];
  if (guardados.length && fila.fecha_cartera && Date.now() - new Date(fila.actualizado).getTime() < TTL_TABLA_MS) {
    return { estado: "ok", respuesta: armarRespuesta(cafci, fila.fecha_cartera, guardados) };
  }

  // 2. Scrape. El idFondo sale del catálogo (lib/ids.js). Sin idFondo no hay ficha: el
  // código CAFCI no está en el catálogo público, así que no hay cartera que mostrar.
  const mapa = await obtenerMapa(supabase);
  const idFondo = mapa[String(cafci)];
  if (!idFondo) return { estado: "sin-fondo" };

  const { fecha, items } = await descargarCartera(idFondo, cafci);
  if (!items.length) {
    // Puede ser un fondo que no publica la cartera O que CAFCI haya cambiado la ficha (el
    // atributo `data-pie-chart-items-value` desapareció): el aviso queda en los logs para poder
    // distinguir los dos casos, porque desde afuera los dos se ven como un 404.
    console.warn(`cartera: la ficha del fondo ${idFondo} (cafci ${cafci}) no trajo activos`);
    return { estado: "sin-cartera" };
  }

  await guardarFila(supabase, cafci, fecha, items);
  return { estado: "ok", respuesta: armarRespuesta(cafci, fecha, items) };
}

// Punto de entrada del endpoint. No tira por "no hay cartera": devuelve el estado y el
// server lo traduce a un código HTTP. Sólo propaga los errores de red o de parseo.
async function obtenerCartera(supabase, cafci) {
  const clave = String(cafci);

  const memo = cache.get(clave);
  if (memo && Date.now() - memo.ts < memo.ttl) return memo.resultado;

  // Dedup: dos pedidos del mismo fondo (doble clic, dos pestañas) comparten una sola
  // descarga en vez de pegarle dos veces a la ficha.
  let enCurso = enVuelo.get(clave);
  if (!enCurso) {
    enCurso = calcularCartera(supabase, cafci).finally(() => enVuelo.delete(clave));
    enVuelo.set(clave, enCurso);
  }
  const resultado = await enCurso;

  // Se cachea también el "sin cartera" (TTL corto): evita golpear la ficha en cada
  // apertura de un fondo que no la publica. Un error de red no se cachea.
  const ttl = resultado.estado === "ok" ? TTL_MEMORIA_MS : resultado.estado === "sin-cartera" ? TTL_SIN_DATOS_MS : 0;
  if (ttl) {
    // Cache acotado: si crece demasiado, se descartan las entradas vencidas.
    if (cache.size > 200) {
      for (const [k, v] of cache) {
        if (Date.now() - v.ts >= v.ttl) cache.delete(k);
      }
    }
    cache.set(clave, { ts: Date.now(), ttl, resultado });
  }
  return resultado;
}

// Sólo para tests: limpia las cachés en memoria.
function limpiarCache() {
  cache.clear();
  enVuelo.clear();
  tablaAusente = 0;
}

module.exports = {
  CARTERA_BASE,
  TTL_MEMORIA_MS,
  TTL_TABLA_MS,
  urlFicha,
  desescaparHtml,
  normalizarFecha,
  parsearCartera,
  armarRespuesta,
  normalizarCafci,
  obtenerCartera,
  limpiarCache,
};
