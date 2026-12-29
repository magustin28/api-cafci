# api-cafci

API REST que sirve las planillas diarias de **Fondos Comunes de Inversión (CAFCI)**.
La consume el dashboard [`cafci-dashboard`](https://github.com/magustin28/dashboard-cafci).

- **Producción:** https://api-cafci-x8m6.onrender.com (Render · plan free)
- **Base de datos:** Supabase (Postgres) — tabla `planillas_cafci` (`fecha`, `datos`)
- **Fuente:** planilla diaria publicada por CAFCI (`https://api.pub.cafci.org.ar/pb_get`)

## Cómo funciona

```
planilla CAFCI (.xls)
   │  cron lun-vie 22:30 (America/Argentina/Buenos_Aires)
   ▼
server.js (Render)  ──insert──►  Supabase · planillas_cafci (fecha, datos jsonb)
   │
   │  GET /api/fondos · /api/fondos/:fecha · /api/fechas
   ▼
cafci-dashboard (GitHub Pages)
```

Cada fila guarda el día completo del Excel ya normalizado:
`{ fechaArchivo, referencias, listado_fondos: [{ categoria_fondo, fondos: [ … ] }] }`.

La clave de la fila (`fecha`) es la **fecha del propio archivo** (`datos.fechaArchivo`), no la
fecha en que se corrió la descarga (`lib/planilla.js`). Eso hace que el guardado sea
**idempotente**: si CAFCI todavía no publicó los cierres del día (feriado, o una corrida que
llegó tarde) el archivo sigue trayendo la planilla del último día hábil y se **actualiza esa
fila**, sin crear una fila con la fecha equivocada. Volver a descargar es inofensivo: si la
planilla ya está guardada y no cambió, no escribe.
`referencias` contiene las fechas de comparación leídas del propio Excel
(`variacion_fecha1`, `variacion_fecha2`, `variacion_fecha3`, `valor_fecha_anterior`,
`patrimonio_fecha_anterior`).

El parser vive en **`lib/leerExcel.js`** (lo comparten `server.js`, `descargar.js` y
`cargar-historico.js`) y hace tres cosas más que antes:

- **Descarta las filas de leyenda** del Excel (advertencias y notas al pie como
  `(*) Determinación…`) y las **categorías que quedan sin fondos**, que antes se guardaban
  como 10 categorías vacías por planilla.
- **Valida antes de guardar** (`validarPlanilla`): que exista la fecha del archivo, que haya
  al menos una categoría con fondos y que el total supere un mínimo (env `MIN_FONDOS`,
  default `1000`). Si no pasa, **no guarda** y el error dispara los reintentos del cron.
- Expone `fechaHoy()` (fecha ART) y `convertirFecha()` (DD/MM/AA → AAAA-MM-DD).

## Endpoints

| Método | Ruta | Descripción |
| --- | --- | --- |
| GET | `/` | Información del servicio (nombre, versión, endpoints) |
| GET | `/api/fondos` | Último día disponible. Acepta `?fields=slim` (ver *Payload liviano*) |
| GET | `/api/fondos/:fecha` | Día específico, `YYYY-MM-DD` (ej. `/api/fondos/2026-10-14`). Acepta `?fields=slim` |
| GET | `/api/fechas` | Fechas disponibles, ascendente, `YYYY-MM-DD` |
| GET | `/api/serie/:cafci` | Serie histórica de un fondo por **código CAFCI**. Acepta `?limite=N` (últimos N puntos). 404 si el código no existe en ninguna planilla |
| GET | `/api/cartera/:cafci` | Composición de cartera del fondo (activos y porcentajes). Se baja de la ficha pública de CAFCI la **primera** vez que se pide y queda cacheada. 404 si el código no está en el catálogo o el fondo no publica la cartera |
| GET | `/api/ids` | Mapa `idClase → idFondo` de CAFCI (una sola fila en `cafci_ids`). 404 si todavía no se refrescó |
| POST | `/api/ids/refrescar` | Fuerza el refresco del mapa desde el catálogo de CAFCI (`Authorization: Bearer <CRON_TOKEN>`). Con `?forzar=1` ignora el ETag |
| GET | `/health` | **Liveness** — sin acceso a red, responde siempre en < 5 s |
| GET | `/health/db` | **Readiness** — consulta a Supabase; devuelve 503 si falla |
| POST | `/api/descargar` | Dispara la descarga a demanda (header `Authorization: Bearer <CRON_TOKEN>`). Con `?dry=1` descarga, parsea y valida **sin escribir** (para probar sin riesgo) y devuelve en `fecha` la **fecha real de la planilla** publicada, en `YYYY-MM-DD` (la misma clave de la fila que reporta `/health/db`). Guarda bajo la fecha del archivo y es idempotente: responde `estado` = `creada` / `actualizada` / `sin cambios`. Lo usa el cron externo de GitHub Actions |

### Respuesta de `/api/serie/:cafci`

```jsonc
{
  "cafci": 6419,                 // código CAFCI del fondo (el identificador estable)
  "fondo": "BAVSA Renta Balanceado IX - Clase A",
  "moneda": "ARS",
  "puntos": [                    // un punto por día en que el fondo aparece en la planilla
    { "fecha": "2026-01-02", "valor": 950.12 },
    { "fecha": "2026-01-05", "valor": 951.03 }
  ],
  "total": 215,                  // puntos antes de aplicar ?limite
  "desde": "2026-01-02",         // primer punto del rango devuelto
  "hasta": "2026-11-20"          // último punto del rango devuelto
}
```

La serie la calcula la función SQL `serie_fondo`, que lee la tabla normalizada `serie_cuotaparte`
(ver `docs/sql/serie_cuotaparte.sql`, se corre una vez en el SQL Editor). La consulta es un lookup
por índice sobre la PK: menos de 1 ms. Si la función todavía no existe, la API cae a un fallback en
memoria (recorre hasta 400 planillas: mucho más lento) y lo avisa por consola. El resultado se
cachea 10 minutos en memoria.

**Timeout de la RPC.** Es una defensa heredada de la primera versión de la función (que recorría el
JSONB de todas las planillas y rozaba el `statement_timeout` de 8 s de Supabase, cortando con
`57014`). Con la tabla normalizada ya no debería dispararse, pero se conserva por si el endpoint
vuelve al camino lento. En ese caso la API:
- reintenta la RPC una vez: el primer intento deja las páginas en la caché de Postgres, así que
  el segundo entra tibio y termina bien;
- comparte UNA sola llamada entre pedidos simultáneos de la misma serie (dedup);
- si aun así falla, responde **503** (transitorio) con `{ "error": "La serie tardó demasiado…" }`
  para que el cliente reintente. Un error que no sea timeout responde 502.

`docs/sql/serie_cuotaparte.sql` crea la tabla `(cafci, fecha, valor, fondo, moneda)`, la mantiene al
día con un trigger al guardar cada planilla y deja la RPC leyéndola. El script habilita **RLS sin
políticas** y revoca los permisos que Supabase da por defecto a `anon`/`authenticated`, así la tabla
queda solo para el backend (la API usa la clave secreta, que saltea RLS).

> **Ojo:** `docs/sql/serie_fondo.sql` quedó **obsoleto**. Es la primera versión de la función
> (recorría el JSONB al vuelo) y, como usa `create or replace`, volver a correrlo **pisa la función
> buena con la lenta** y vuelven los 502/503. Se conserva sólo como referencia histórica.

### Respuesta de `/api/cartera/:cafci`

```jsonc
{
  "cafci": 308,
  "fecha": "2026-11-05",         // el "Valores al …" que publica la ficha (null si no lo trae)
  "items": [                     // de mayor a menor, en el orden que publica CAFCI
    { "nombre": "Cta Cte $ Rem Bco Credicoop", "porcentaje": 13.9 },
    { "nombre": "Pzo Fi $ Bco Nacion", "porcentaje": 13.4 }
  ],
  "total": 17,                   // cantidad de activos
  "porcentajeTotal": 100         // suma de los porcentajes (la cartera suele cerrar en 100)
}
```

**De dónde sale.** La cartera **no** está en la planilla diaria (ninguna de sus 50 claves la trae),
así que se scrapea la ficha pública de CAFCI
(`https://estadisticas.cafci.org.ar/fondos/{idFondo}?clase={código CAFCI}`): los datos vienen como
JSON escapado en el atributo `data-pie-chart-items-value` de un `<canvas>`, así que alcanza con
desescaparlo y parsearlo (no hace falta un navegador headless). El `idFondo` sale del mapa de
`/api/ids`; hacen falta **los dos** ids porque colisionan entre sí (el fondo padre `1856` es BAVSA,
pero el CAFCI `1856` es Premier Performance). Todo el parseo vive en `lib/cartera.js`.

**Caché.** La cartera es **mensual** (CAFCI la publica con ~1 mes de rezago: la ficha del 27/11 traía
"Valores al 30/10"), así que se guarda **24 h en memoria** y **7 días en la tabla `cartera_fondos`**
(ver `docs/sql/cartera_fondos.sql`). La fila la escribe la API **a demanda**: no hay cron ni recorrido
de los 4.400 fondos. Un fondo que no publica cartera responde 404 y se recuerda 6 h en memoria para
no golpear la ficha en cada apertura; los pedidos simultáneos del mismo fondo comparten una sola
descarga (dedup). Si la tabla todavía no existe, el endpoint funciona igual (scrapea y lo avisa por
consola), igual que `/api/serie` con su RPC.

### Respuesta de `/api/fondos`

```jsonc
{
  "fecha": "14/10/26",                       // datos.fechaArchivo, DD/MM/AA (OJO: /api/descargar y /health/db usan AAAA-MM-DD)
  "datos": {
    "referencias": {
      "variacion_fecha1": "30/09/26",
      "variacion_fecha2": "30/12/25",
      "variacion_fecha3": "30/09/25",
      "valor_fecha_anterior": "13/10/26",
      "patrimonio_fecha_anterior": "13/10/26"
    },
    "listado_fondos": [
      {
        "categoria_fondo": "Renta Variable Peso Argentina",
        "fondos": [
          {
            "Codigo CNV": 1901,
            "Fondo": "BAVSA Renta Balanceado IX - Clase A",
            "Código CAFCI": 6419,
            "Moneda Fondo": "ARS",
            "Clasificación_Región": "Arg",
            "Clasificación_Horizonte": "Flex",
            "Patrimonio_Actual": 790407961.95,
            "Patrimonio_13/10/26": 801028919.72,
            "Variacion cuotaparte %_30/09/26": 0.125,
            "Valor (mil cuotapartes)_Actual": 1094.438
          }
        ]
      }
    ]
  }
}
```

> Los nombres de las claves de `fondos` son los encabezados del Excel de CAFCI, e
> **incluyen las fechas** (`Variacion cuotaparte %_30/09/26`, `Patrimonio_13/10/26`).
> Eso es intencional: Supabase (`jsonb`) reordena las claves alfabéticamente, así que
> el dashboard no puede depender del orden ni de índices de columna.
> Si CAFCI cambia un encabezado, cambian las claves → revisar
> `cafci-dashboard/src/hooks/useFondos.js`. Para evitar ese acoplamiento, usar
> `?fields=slim`, que devuelve nombres estables.

### Payload liviano: `?fields=slim` (o `?slim=1`)

El dashboard usa **22 de los 47 campos** de cada fondo. Con este parámetro la API devuelve sólo
esos 22, con **nombres estables** (no dependen de los encabezados del Excel) y cada fondo como
un **array de valores** en el orden que indica `campos`:

| Respuesta | Sin comprimir | Brotli |
| --- | --- | --- |
| Completa (47 campos) | 5.659 KB | 212 KB |
| `?fields=slim` (22 campos) | **848 KB (15,0%)** | **136 KB (64,0%)** |

*Medido sobre la planilla del 16/10/2026 (4.269 fondos).*

```jsonc
GET /api/fondos/2026-10-16?fields=slim
{
  "fecha": "16/10/26",
  "slim": true,
  "datos": {
    "referencias": { /* igual que en la respuesta completa */ },
    "campos": ["cnv","fondo","moneda","region","horizonte","varMes","varAnio","varAnual",
               "patrimonio","socGerente","cafci","valor","valorVarPct","socDepositaria",
               "honSD","honSG","minimoInversion","patrimonioAnt","valorAnt","valorReexp",
               "clasificacion","plazoLiq"],
    "listado_fondos": [
      { "categoria_fondo": "Renta Variable Peso Argentina",
        "fondos": [ [1901, "BAVSA Renta Balanceado IX - Clase A", "ARS", "Arg", "Flex", /* … */] ] }
    ]
  }
}
```

**Sin el parámetro la respuesta es la completa e idéntica a la de siempre** (la clave `slim` no
se serializa), así que el parámetro es 100% compatible y opt-in.

Campos incluidos — el nombre estable es el contrato con el cliente:

| Estable | Encabezado del Excel | Estable | Encabezado del Excel |
| --- | --- | --- | --- |
| `cnv` | Codigo CNV | `valor` | Valor (mil cuotapartes)_Actual |
| `fondo` | Fondo | `valorVarPct` | Valor (mil cuotapartes)_Variac. % |
| `moneda` | Moneda Fondo | `socDepositaria` | Sociedad Depositaria |
| `region` | Clasificación_Región | `honSD` | Honorarios Adm. SD |
| `horizonte` | Clasificación_Horizonte | `honSG` | Honorarios Adm. SG |
| `varMes` | Variacion cuotaparte %_`variacion_fecha1` | `minimoInversion` | Mínimo de Inversión |
| `varAnio` | Variacion cuotaparte %_`variacion_fecha2` | `patrimonioAnt` | Patrimonio_`patrimonio_fecha_anterior` |
| `varAnual` | Variacion cuotaparte %_`variacion_fecha3` | `valorAnt` | Valor (mil cuotapartes)_`valor_fecha_anterior` |
| `patrimonio` | Patrimonio_Actual | `valorReexp` | Valor (mil cuotapartes)_Reexp.Pesos |
| `socGerente` | Sociedad Gerente | `clasificacion` | Código de Clasificación |
| `cafci` | Código CAFCI | `plazoLiq` | Plazo Liq. *(días, valor crudo)* |

- Las 4 claves con fecha se resuelven con `referencias` (lo que CAFCI publica en la fila 9).
- `plazoLiq` viaja **crudo** (en días): el formateo para mostrar es del cliente
  (`cafci-dashboard/src/lib/utils.js`, `formatPlazoLiq`).
- El nombre de la categoría no es un campo: viaja en `categoria_fondo` de cada categoría.
- Si algún campo falta en el Excel, se devuelve `null` (no rompe).

### Link a la ficha de CAFCI: mapa de ids (`lib/ids.js`)

El dashboard tiene un link "ver ficha" por cada fondo. La ficha del sitio de CAFCI se arma con
**dos** ids: `/fondos/{idFondo}?clase={idClase}`. El `idClase` es el **Código CAFCI** del Excel
(el campo `cafci` del slim), pero el **idFondo no viene en la planilla**: es un id interno del
sitio. Usar el código CNV en su lugar abre otro fondo (el `394` de 1810 Ahorro mostraba Delta
Pesos; el correcto es `304`).

El catálogo público `https://estadisticas.cafci.org.ar/consulta-de-fondos.json` (~2,9 MB, ~1.200
fondos y ~4.900 clases) trae la relación. `lib/ids.js` lo baja, arma el mapa
`idClase → idFondo` y lo guarda en Supabase:

- **Tabla `cafci_ids`**: **una sola fila** (`id = 'mapa'`), que se **reemplaza** en cada refresco
  (upsert). No acumula historial. Columnas: `id` (text, PK), `mapa` (jsonb), `etag`,
  `generated_at`, `total_fondos`, `total_clases` y `actualizado` (timestamptz). Tiene RLS activo
  y **sin políticas**: sólo la clave secreta la lee y la escribe. El DDL de creación se corre una
  sola vez desde el SQL Editor de Supabase y **no se versiona**; queda en el archivo local
  `docs/sql/cafci_ids.sql` de este repo (la carpeta `docs/` está en el `.gitignore`).
- **Refresco**: en el mismo run de la descarga diaria (`POST /api/descargar` y el cron) y a demanda
  con `POST /api/ids/refrescar`. No hay cron propio: la planilla se publica una vez al día.
- **ETag**: se guarda el `etag` del catálogo y el próximo pedido manda `If-None-Match`; si CAFCI
  responde `304`, no se reescribe nada. El refresco es barato.
- **Enriquecido**: en `?fields=slim`, cada fila recibe un campo `idFondo` al final de `campos`
  (23 en total). Si el mapa no está disponible (tabla sin migrar, Supabase caído), el payload sale
  sin `idFondo` y el dashboard usa su copia local de respaldo (`cafciIds.js`).
- **Caché**: el mapa se lee una vez por proceso. Si la tabla no existe todavía, se reintenta como
  mucho una vez por minuto (para no llenar los logs).

## Variables de entorno

| Variable | Requerida | Descripción |
| --- | --- | --- |
| `SUPABASE_URL` | ✔ | Project URL de Supabase |
| `SUPABASE_KEY` | ✔ | Clave **secreta** (`sb_secret_…` / service role). **Saltea RLS**: sólo se usa del lado servidor |
| `PORT` | — | Puerto local (default `3000`). Render inyecta `PORT` (default `10000`) |
| `CRON_TOKEN` | ✔ (cron externo) | Token que protege `POST /api/descargar`. Se carga en Render → Environment **y** como secret en GitHub |
| `MIN_FONDOS` | — | Mínimo de fondos para guardar una planilla (default `1000`) |

- **Local:** copiar `.env.example` → `.env` y completar. El `.env` está en `.gitignore`.
- **Render:** panel → servicio → *Environment* → *Add Environment Variable*.

## Correr en local

```bash
npm install
npm start            # http://localhost:3000/health
```

Otros scripts:

```bash
npm run check        # valida la sintaxis de los .js
npm run descargar    # fuerza la descarga de la planilla de hoy
npm run historico    # carga todos los .xls de ./historico
```

> `descargar.js`, `cargar-historico.js`, `historico/` y `verAnterior/` están en
> `.gitignore`: son herramientas y archivos locales, no forman parte del repo.

## Deploy en Render

Web Service · runtime Node · branch `main`:

| Ajuste | Valor |
| --- | --- |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Health Check Path | `/health` |
| Env vars | `SUPABASE_URL`, `SUPABASE_KEY` |

Render usa `npm start` como Start Command por defecto para servicios Node, y ese script
ahora existe en `package.json` (→ `node server.js`): el repo es autosuficiente y ya no
depende de un comando configurado a mano en el panel.

`render.yaml` **no se aplica solo**: Render sólo lo lee al crear un Blueprint. Antes de
conectarlo, leer el encabezado de ese archivo (`name`, `plan` y `region` deben coincidir
exactamente con el servicio actual, o se crearía un servicio nuevo con otra URL).

## Health checks

Render envía probes cada pocos segundos a cada instancia:

- Por defecto: **TCP** al puerto público (`10000` en Render).
- Con `healthCheckPath: /health`: GET HTTP; sano = 2xx/3xx **en menos de 5 s**.
- Deploy nuevo: si no pasan en 15 min, **se cancela el deploy** y sigue la versión anterior.
- Instancia viva: 15 s fallando → deja de enrutar tráfico; 60 s → **Render reinicia la instancia**.

Por eso `/health` no consulta Supabase: si la base tarda más de 5 s, Render reiniciaría el
contenedor sin motivo. La verificación real de la base está en `/health/db` (503 si falla).

## Limitaciones conocidas (plan free de Render)

- El servicio **se suspende a los 15 minutos sin tráfico** y tarda ~1 minuto en despertar:
  el primer request del día puede demorar (el dashboard reintenta).
- El **cron interno** corre dentro del proceso (lun-vie 22:30 ART): si el servicio está
  suspendido o Render lo reinicia justo antes, ese día se pierde. Por eso ahora hay un
  **cron externo** (`.github/workflows/descarga-diaria.yml`) a las 22:40 ART que hace
  `POST /api/descargar` y después verifica que **la base esté al día con la planilla publicada**
  → si no, falla el job y GitHub avisa por mail. La verificación compara dos fechas en
  `YYYY-MM-DD`: la de `/api/descargar?dry=1` (clave de la fila) contra la de `/health/db`.
  ⚠️ Ojo con los formatos al tocar ese chequeo: `/api/fondos` devuelve `datos.fechaArchivo` en
  `DD/MM/AA`, así que **no** es la misma representación (el 21/10/2026 el chequeo se rompió por
  esto y el job falló aunque la base estaba al día). El **keep-alive** de UptimeRobot sigue siendo
  clave: evita el cold start de ~1 min en el primer uso del día **y** que el servicio esté
  dormido a la hora del cron.
- 🔁 **Mapa de ids a mano**: `.github/workflows/refrescar-ids.yml` (sólo `workflow_dispatch`) hace
  `POST /api/ids/refrescar` y después verifica `GET /api/ids`. Sirve para llenar el mapa la
  primera vez (cuando la tabla `cafci_ids` está vacía) sin esperar al cron de la noche. No tiene
  cron propio porque la descarga diaria ya refresca el mapa en el mismo run. El disparo manual de
  `descarga-diaria.yml` ahora tiene un input `dry` (por defecto `false`): antes **todo** disparo
  manual era en modo seco y no escribía nada, así que no servía para llenar la base.
- ⚠️ **Los `schedule` de GitHub Actions no son puntuales**: corren en una cola compartida y la
  documentación avisa que se pueden **demorar horas** en períodos de alta carga (o descartar el
  job). El 20/10/2026 la corrida pautada para las 22:40 ART se ejecutó a las **03:34 ART del día
  siguiente** (+294 min). Por eso: (a) el guardado es **idempotente** (la clave es la fecha del
  archivo, correr tarde no rompe nada), (b) la verificación se hace contra **la planilla
  publicada** y no contra "hoy", y (c) el cron **interno** (22:30 ART) sigue siendo el
  principal. Además los schedules se **desactivan solos tras 60 días sin actividad** en el
  repo: conviene mirar la pestaña *Actions* cada tanto (cualquier push los mantiene vivos).
- 📚 **Recarga histórica: CAFCI no publica el pasado, pero la CNV sí lo archiva.** La API de CAFCI
  (`https://api.pub.cafci.org.ar/pb_get`) devuelve **siempre la última planilla** y **no acepta
  parámetro de fecha** (probadas 15 variantes: `?fecha=`, `?date=`, `?d=`, `?pd=`, `?periodo=`,
  `?fechaDesde=`, … todas devuelven el mismo archivo; el resto de las rutas responde
  `403 {"error":"Route not allowed"}` por la lista blanca de CloudFront y la API de socios
  `api.cafci.org.ar/pb_get` pide `Bearer realm="Users"`).
  **La CNV, en cambio, archiva el mismo archivo** —idéntico nombre `AAAAMMDD_Planilla_Diaria_A.xlsx`—
  y lo indexa por fecha en una página pública: `SitioWeb/FondosComunesInversion/CuotaPartes`
  (1.650 fechas, desde enero 2020; cada día con sus revisiones). El flujo que usa
  `cargar-historico-cnv.js`, sin credenciales:
  1. índice: la página de cuotapartes (trae todas las filas, ocultas tras "VER MÁS");
  2. metadata: `aif2.cnv.gov.ar/Presentations/publicview/<GUID>` → nombre del archivo + GUID del blob + hash;
  3. valet key **pública**: `aif2.cnv.gov.ar/api/ValetKeyProvider/GetPublicValetKey/<blob>?operation=DownloadBlob%2F`
     (la ruta sin `Public` —`GetValetKey`— redirige a ADFS y exige login);
  4. archivo: **`POST`** a `blob.cnv.gov.ar/BlobWebService.svc/DownloadBlob/<blob>` con el header
     `ValetKey` (¡con GET responde 400!).

  ```bash
  npm run historico-cnv -- 2026-01-01              # desde esa fecha hasta hoy
  npm run historico-cnv -- 2026-01-01 2026-03-31   # rango
  npm run historico-cnv -- 2026-01-01 --dry        # no escribe en Supabase
  npm run historico-cnv -- 2026-01-01 --guardar    # además deja los .xlsx en historico/
  npm run historico-cnv -- 2026-01-01 --forzar     # rebaja aunque la fila ya esté
  ```

  Es idempotente y saltea las fechas que ya están en la base. `historico/` (gitignoreada) sigue
  sirviendo para archivos guardados a mano: con cualquier nombre, porque la fecha la manda la celda
  E12. En todos los casos el **nombre del archivo** (el que manda CAFCI en `Content-Disposition` o
  el del `.xlsx`) se **cruza con E12**: si no coinciden queda un `⚠️` en los logs (manda E12) y, si
  E12 viniera vacío, se usa como fecha.
- **Keep-alive (UptimeRobot):** monitor HTTP cada **5 minutos** contra `GET /health`. Se
  monitorea `/health` y no `/` a propósito: no toca la base (no gasta egress de Supabase) y
  sólo un request real provoca el spin-up — Render responde `/robots.txt` en el borde, sin
  despertar el servicio. Con un ping cada 5 min nunca se llega a los 15 min de inactividad.
- **Bandwidth: 5 GB/mes** (incluidos en el plan Hobby de Render; Pro 25 GB, Scale 1 TB). Es la
  cuota a vigilar en Render → *Billing* → *Usage*, porque cada consulta sirve la planilla
  completa; `?fields=slim` existe justamente para estirar ese límite:

  | Respuesta | Por consulta | Con brotli | Consultas hasta agotar los 5 GB |
  | --- | --- | --- | --- |
  | Completa (47 campos) | 5,53 MB | 212 KB | ~926 → **~24.700** |
  | `?fields=slim` (22 campos) | 848 KB | 136 KB | ~6.183 → **~38.500** |

  La columna *por consulta* es el JSON sin comprimir (el piso conservador): en la práctica
  Render sirve las respuestas con brotli, así que lo que viaja de verdad es lo de la columna
  *con brotli* (los tamaños comprimidos pueden variar unos KB según el algoritmo que negocie
  el cliente —brotli o gzip—). Medido con `curl`: aceptando compresión, una descarga real de
  `?fields=slim` pesa 179 KB con gzip y 136 KB con brotli.
  Del lado de Supabase (plan free: 0,5 GB de base y 5 GB de egress/mes) el ahorro es similar:
  cada lectura de `planillas_cafci` son 5,53 MB de jsonb sin comprimir con la respuesta
  completa y 848 KB con `?fields=slim`; PostgREST también comprime el tramo Supabase → API (no
  se verificó con headers, pero una lectura de la fila completa medida desde el cliente tarda
  menos que un `select` de una sola columna, lo que indica que el tamaño no manda).
  En la práctica el navegador baja la planilla **como mucho una vez por hora y por pestaña**
  (la cache de `sessionStorage` vence a los 60 min: ver `CACHE_TTL_MS` en el dashboard), así
  que el consumo real queda muy por debajo del límite. El proyecto free de Supabase se pausa
  tras **1 semana sin actividad**: la carga diaria del cron lo mantiene activo.
- El filesystem es efímero: los archivos locales se pierden en cada deploy.
- No hay historial de logs propio: se consultan en el panel de Render.

## Seguridad

- `SUPABASE_KEY` es una clave **secreta** de Supabase (sb_secret_…), que saltea RLS.
- **Una clave secreta por entorno** — recomendación de Supabase (*"use a separate secret
  key for each backend component"*): `api-render` en Render → Environment y `local-dev` en
  el `.env` local. Si una se filtra, se revoca **solo esa** sin tocar la otra, y el `.env`
  de desarrollo nunca contiene la credencial de producción.
  Se administran en Supabase → **Project Settings → API Keys** (crear / revocar / rotar).
- Las claves `sb_secret_…` no son JWT: viajan en el header `apikey`, no en
  `Authorization: Bearer` (el SDK de JS ya lo maneja; sólo tenerlo en cuenta con otras librerías).
- Para rotar: crear la clave nueva, actualizar el destino (Render o `.env`), verificar y
  revocar la vieja **al final** — conviven, así que no hay caída.
- **Modelo de RLS (verificado el 20/10/2026).** Hay dos tramos, cada uno con su clave:
  - **Dashboard → Supabase** con la clave *publishable* (`sb_publishable_…`, la única que
    llega al navegador): Auth y las tablas propias del usuario.
  - **API → Supabase** con la clave *secreta* (`SUPABASE_KEY`), que saltea RLS.

  El RLS está activo en todas las tablas y **la clave publishable no ve ninguna fila**: la tabla
  de planillas no tiene *ninguna* política (deny-all: sólo la clave secreta la lee) y las tablas
  del dashboard tienen políticas `user_id = auth.uid()`, así que cada usuario ve únicamente sus
  filas cuando está logueado. Comprobado contra la API REST de PostgREST con las dos claves: la
  publishable devuelve 0 filas en todas las tablas y la secreta sí lee. O sea: aunque la clave
  publishable es pública por diseño, por sí sola no expone ningún dato.
  El detalle de las tablas, sus columnas y su DDL queda en la documentación local (no versionada).
- `cors()` está abierto a cualquier origen (a evaluar: restringirlo a GitHub Pages).
- No hay rate limiting en los endpoints públicos.

## Convención de nombres

Los objetos de la base van en **minúsculas `snake_case`**, con las tablas en plural (por ejemplo
`planillas_cafci`).
En Postgres un identificador creado con mayúsculas queda *case-sensitive* y obliga a
entrecomillarlo en cada consulta (`select * from "planillas_cafci"`), y es la causa típica del
error `relation "planillascafci" does not exist` cuando alguien se olvida de las comillas.
*(La tabla principal se renombró de `PlanillasCAFCI` a `planillas_cafci` por este motivo.)*

## Convención de commits

Se sigue [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`<tipo>(<ámbito>): <descripción>`.

- Descripción en minúscula y en **imperativo** ("agrega", no "agregué"), sin punto final y ≤ 72 caracteres.
- Línea en blanco entre el título y el cuerpo. El cuerpo usa las secciones
  `Por qué:` / `Qué cambia:` / `Impacto:` envueltas a ~76 columnas.
- Ejemplo: `feat(api): deploy reproducible con health checks y documentación`.

| Tipo | Cuándo |
| --- | --- |
| `feat` | nueva funcionalidad (endpoints, componentes, tabs) |
| `fix` | corrección de un bug |
| `docs` | sólo documentación (README, `.env.example`) |
| `refactor` | reestructurar sin cambiar comportamiento |
| `perf` | mejora de rendimiento |
| `build` | `package.json`, dependencias, script `start`, `engines` |
| `ci` | GitHub Actions, deploy, cron |
| `chore` | tareas varias (config, `render.yaml`, `.gitignore`) |

Ámbitos usados: `api`, `dashboard`, `parser`, `deploy`, `db`, `docs`.

## Tests

```bash
npm test        # node --test (runner de Node, sin dependencias nuevas)
```

`test/leerExcel.test.js` cubre el parser compartido. `test/slim.test.js` cubre el payload
liviano (estructura, nombres estables, resolución de las claves con fecha y **equivalencia
campo por campo** contra la respuesta completa). `test/ids.test.js` cubre el mapa de ids
(`armarMapa` y `enriquecerConIds`: orden del campo nuevo, filas sin mapeo y payload sin
`cafci`). `test/planilla.test.js` cubre `lib/planilla.js`:
que la clave sea la **fecha del archivo** (y no la del run) y los casos crear / actualizar / sin
cambios, incluidos los dos incidentes reales: la corrida que cruzó la medianoche (20/10) y los
feriados. El Excel de prueba se genera **en memoria** con la propia librería `xlsx`, replicando la estructura del archivo de CAFCI (fila 8: grupos; fila 9: sub-encabezados con las fechas de referencia; E12: fecha del archivo; de la fila 11 en adelante: categorías y fondos), así que no hay fixture binario que mantener en el repo. El mismo fixture se puede generar una fila más arriba (`excelDePrueba(false, 1)`), que es como llega la copia de la CNV.

Qué se verifica:

- `leerExcel`: fecha del archivo, las 5 referencias, categorías y fondos, descarte de leyendas y categorías vacías, filas con datos pero sin nombre de fondo, y las claves que combinan grupo + sub-encabezado (las que consume el dashboard).
- `convertirFecha`: `DD/MM/AA` y `DD/MM/AAAA`, y formato inválido.
- `fechaHoy`: formato, y que use la fecha de Argentina y no la de UTC (el día cambia a las 21:00 ART).
- `validarPlanilla`: falta de fecha, sin categorías, sin fondos, planilla incompleta, mínimo por argumento, y `MIN_FONDOS` del entorno con su valor por defecto (1000).

> **La fila del encabezado se busca, no se asume.** CAFCI publica la planilla con el rango en A1
> (encabezado en las filas 8-9, fecha en E12). La copia que archiva la CNV —el mismo archivo— viene
> con el rango en A2: encabezado en las filas 7-8 y fecha en E11. El parser busca la fila que arranca
> con "Fondo" (columna A) y toma la fecha de la columna E a partir de ahí, así que las dos versiones
> se leen igual.

> La fila 8 del fixture queda **densa** a propósito: `sheet_to_json` devuelve arrays con huecos en las celdas vacías y el parser arma los nombres con `encabezado1.map(...)`, que saltea los huecos. En el archivo real cada grupo se repite a lo ancho de sus columnas, por eso las claves aparecen completas.

## Estructura

```
cafci-api/
├── server.js             # API Express + cron de descarga (lo único que corre en Render)
├── lib/leerExcel.js      # parser del Excel de CAFCI + fechaHoy / convertirFecha / validarPlanilla
├── lib/planilla.js       # clave de la fila (fecha del archivo) + guardado idempotente
├── lib/slim.js           # payload liviano: 22 campos estables (+ idFondo si el mapa está disponible)
├── lib/ids.js            # mapa idClase → idFondo de CAFCI (link a la ficha) + refresco con ETag
├── lib/serie.js          # serie histórica por código CAFCI (fallback en memoria de la RPC)
├── .github/workflows/descarga-diaria.yml   # cron externo (22:40 ART) → POST /api/descargar
├── .github/workflows/refrescar-ids.yml     # (manual) refresca el mapa de ids → POST /api/ids/refrescar
├── descargar.js          # (local) fuerza una descarga puntual
├── cargar-historico.js   # (local) carga masiva desde ./historico
├── cargar-historico-cnv.js # (local) recarga el histórico desde los documentos públicos de la CNV
├── render.yaml           # documentación inerte del servicio en Render
├── test/leerExcel.test.js # tests del parser (npm test, sin dependencias nuevas)
├── test/slim.test.js     # tests del payload liviano
├── test/planilla.test.js # tests de la clave del archivo y del guardado idempotente
├── test/ids.test.js      # tests del mapa de ids (armado y enriquecido del payload)
├── test/serie.test.js    # tests de la serie histórica (normalización, búsqueda y recorte)
├── docs/sql/cafci_ids.sql  # (local, no versionado) DDL de la tabla cafci_ids
├── docs/sql/serie_fondo.sql # (local, no versionado) OBSOLETO: 1a version de la funcion (no correr)
├── docs/sql/serie_cuotaparte.sql # (local, no versionado) tabla normalizada + funcion serie_fondo (en uso)
├── docs/operacion.md     # (local, no versionado) claves, tablas internas y rotación
├── docs/otherFunctions.md # (local, no versionado) endpoints de desarrollo (referencia)
├── .env.example          # plantilla de variables de entorno
└── package.json
```

