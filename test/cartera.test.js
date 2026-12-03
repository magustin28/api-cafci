// ─────────────────────────────────────────────────────────────
//  Tests de la composición de cartera (lib/cartera.js).
//  Correr:  npm test
//
//  Todo lo que se testea acá es puro: el parseo del HTML de la ficha, el
//  desescapado de entidades y el armado de la respuesta. El scrape y las
//  cachés (memoria y Supabase) se prueban contra el servicio real.
// ─────────────────────────────────────────────────────────────
const test = require("node:test");
const assert = require("node:assert/strict");
const { CARTERA_BASE, urlFicha, desescaparHtml, normalizarFecha, parsearCartera, armarRespuesta, normalizarCafci } = require("../lib/cartera");

// Fragmento real de la ficha (fondo 304, clase 308 = "1810 Ahorro"), recortado a 3 activos.
const FICHA = `<!DOCTYPE html>
<html>
  <body>
    <div id="cartera" class="divContent">
      <h2 id="title-composicion-cartera">Composición de Cartera</h2>
      <div class="valores">Valores al 30/10/2026</div>
      <div class="clear"></div>
      <div id="pie-chart" style="position:relative; height:320px;">
        <canvas data-controller="pie-chart"
                data-pie-chart-items-value="[{&quot;nombre&quot;:&quot;Cta Cte $ Rem Bco Credicoop&quot;,&quot;porcentaje&quot;:13.7},{&quot;nombre&quot;:&quot;Pzo Fi $ Bco Nacion&quot;,&quot;porcentaje&quot;:11.9},{&quot;nombre&quot;:&quot;Resto de Activos&quot;,&quot;porcentaje&quot;:2.5}]">
        </canvas>
      </div>
    </div>
  </body>
</html>`;

test("urlFicha: arma la URL con el id del fondo padre y el código CAFCI como clase", () => {
  assert.equal(urlFicha(304, 308), `${CARTERA_BASE}/304?clase=308`);
  // Los ids colisionan entre sí: el fondo padre 1856 es BAVSA y el CAFCI 1856 es Premier
  // Performance. Por eso van SIEMPRE los dos, y en este orden.
  assert.equal(urlFicha(1856, 6420), "https://estadisticas.cafci.org.ar/fondos/1856?clase=6420");
});

test("desescaparHtml: resuelve las comillas del atributo", () => {
  assert.equal(desescaparHtml("[{&quot;nombre&quot;:&quot;Pzo Fi $ Bco Nacion&quot;}]"), '[{"nombre":"Pzo Fi $ Bco Nacion"}]');
});

test("desescaparHtml: resuelve entidades con nombre y numéricas", () => {
  assert.equal(desescaparHtml("Bco. &amp; Cia"), "Bco. & Cia");
  assert.equal(desescaparHtml("L&#39;Oreal"), "L'Oreal");
  assert.equal(desescaparHtml("C&oacute;rdoba"), "C&oacute;rdoba"); // no está en la tabla: queda igual
  assert.equal(desescaparHtml("C&#243;rdoba"), "Córdoba");
  assert.equal(desescaparHtml("C&#xF3;rdoba"), "Córdoba");
  assert.equal(desescaparHtml("a&nbsp;b"), "a b");
  assert.equal(desescaparHtml("&lt;ON&gt;"), "<ON>");
});

test("desescaparHtml: &amp; va al final para no desescapar de más", () => {
  // El nombre de un activo puede traer un & literal: en la página se ve &amp; y al
  // desescapar UNA vez tiene que quedar &. Si &amp; se resolviera primero, un &amp;lt;
  // (que era el texto "&lt;") seguiría bajando a "<" y quedaría desescapado de más.
  assert.equal(desescaparHtml("A &amp; B"), "A & B");
  assert.equal(desescaparHtml("A &amp;lt; B"), "A &lt; B");
});

test("desescaparHtml: descarta un código numérico inválido en vez de tirar", () => {
  assert.equal(desescaparHtml("a&#999999999;b"), "ab");
});

test("normalizarFecha: DD/MM/AAAA → ISO", () => {
  assert.equal(normalizarFecha("30/10/2026"), "2026-10-30");
  assert.equal(normalizarFecha(" 01/02/2026 "), "2026-02-01");
});

test("normalizarFecha: devuelve null si no es DD/MM/AAAA", () => {
  assert.equal(normalizarFecha("2026-10-30"), null);
  assert.equal(normalizarFecha("30-10-2026"), null);
  assert.equal(normalizarFecha(""), null);
  assert.equal(normalizarFecha(null), null);
  assert.equal(normalizarFecha(undefined), null);
});

test("parsearCartera: extrae la fecha y los activos de la ficha real", () => {
  const { fecha, items } = parsearCartera(FICHA);
  assert.equal(fecha, "2026-10-30");
  assert.deepEqual(items, [
    { nombre: "Cta Cte $ Rem Bco Credicoop", porcentaje: 13.7 },
    { nombre: "Pzo Fi $ Bco Nacion", porcentaje: 11.9 },
    { nombre: "Resto de Activos", porcentaje: 2.5 },
  ]);
});

test("parsearCartera: respeta el orden que manda CAFCI", () => {
  const html = FICHA.replace(
    '[{&quot;nombre&quot;:&quot;Cta Cte $ Rem Bco Credicoop&quot;,&quot;porcentaje&quot;:13.7},{&quot;nombre&quot;:&quot;Pzo Fi $ Bco Nacion&quot;,&quot;porcentaje&quot;:11.9},{&quot;nombre&quot;:&quot;Resto de Activos&quot;,&quot;porcentaje&quot;:2.5}]',
    '[{&quot;nombre&quot;:&quot;Resto de Activos&quot;,&quot;porcentaje&quot;:60},{&quot;nombre&quot;:&quot;ON YPF&quot;,&quot;porcentaje&quot;:40}]',
  );
  assert.deepEqual(
    parsearCartera(html).items.map((i) => i.nombre),
    ["Resto de Activos", "ON YPF"],
  );
});

test("parsearCartera: sin el bloque de cartera devuelve items vacíos", () => {
  const { fecha, items } = parsearCartera("<html><body><h1>Fondo</h1></body></html>");
  assert.deepEqual(items, []);
  assert.equal(fecha, null);
});

test("parsearCartera: sin canvas pero con la fecha, igual devuelve la fecha", () => {
  const { fecha, items } = parsearCartera('<div class="valores">Valores al 31/08/2026</div>');
  assert.equal(fecha, "2026-08-31");
  assert.deepEqual(items, []);
});

test("parsearCartera: un atributo con JSON roto no rompe la respuesta", () => {
  const html = '<canvas data-pie-chart-items-value="[{&quot;nombre&quot;:&quot;A&quot;,&quot;porcentaje&quot;:1}">';
  assert.deepEqual(parsearCartera(html).items, []);
});

test("parsearCartera: si el JSON no es una lista, devuelve items vacíos", () => {
  const html = '<canvas data-pie-chart-items-value="{&quot;nombre&quot;:&quot;A&quot;}">';
  assert.deepEqual(parsearCartera(html).items, []);
});

test("parsearCartera: descarta los activos sin nombre o con porcentaje no numérico", () => {
  const html =
    '<canvas data-pie-chart-items-value="[{&quot;nombre&quot;:&quot;  &quot;,&quot;porcentaje&quot;:5},' +
    '{&quot;nombre&quot;:&quot;Pzo Fi&quot;,&quot;porcentaje&quot;:&quot;sin dato&quot;},' +
    '{&quot;nombre&quot;:&quot;  ON YPF  &quot;,&quot;porcentaje&quot;:&quot;7.5&quot;}]">';
  assert.deepEqual(parsearCartera(html).items, [{ nombre: "ON YPF", porcentaje: 7.5 }]);
});

test("parsearCartera: tolera un html vacío o nulo", () => {
  assert.deepEqual(parsearCartera(""), { fecha: null, items: [] });
  assert.deepEqual(parsearCartera(null), { fecha: null, items: [] });
  assert.deepEqual(parsearCartera(undefined), { fecha: null, items: [] });
});

test("armarRespuesta: informa la cantidad de activos y la suma de porcentajes", () => {
  const items = [
    { nombre: "A", porcentaje: 13.7 },
    { nombre: "B", porcentaje: 11.9 },
    { nombre: "Resto de Activos", porcentaje: 2.5 },
  ];
  const r = armarRespuesta(308, "2026-10-30", items);
  assert.equal(r.cafci, 308);
  assert.equal(r.fecha, "2026-10-30");
  assert.equal(r.total, 3);
  assert.equal(r.porcentajeTotal, 28.1);
  assert.deepEqual(r.items, items);
});

test("armarRespuesta: redondea la suma a 2 decimales", () => {
  const r = armarRespuesta(1, "2026-10-30", [
    { nombre: "A", porcentaje: 33.333 },
    { nombre: "B", porcentaje: 33.333 },
    { nombre: "C", porcentaje: 33.334 },
  ]);
  assert.equal(r.porcentajeTotal, 100);
});

test("normalizarCafci: se reexporta el mismo validador que usa la serie", () => {
  assert.equal(normalizarCafci("308"), 308);
  assert.equal(normalizarCafci("308.5"), null);
  assert.equal(normalizarCafci(null), null);
});
