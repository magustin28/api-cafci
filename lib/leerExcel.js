// ─────────────────────────────────────────────────────────────
//  Parser de la planilla diaria de CAFCI.
//  Antes estaba duplicado en server.js, descargar.js y cargar-historico.js.
//  Lo usan los tres (este último también `convertirFecha`).
//
//  El MISMO archivo llega con el encabezado en dos posiciones: CAFCI lo publica con dos filas
//  arriba (rango A1:AU4401, encabezado en las filas 8-9) y la copia que archiva la CNV tiene una
//  fila menos (rango A2:AU4401, encabezado en las filas 7-8). Por eso la fila del encabezado se
//  BUSCA, no se asume.
// ─────────────────────────────────────────────────────────────
const XLSX = require("xlsx");

// Fecha de hoy en Argentina como YYYY-MM-DD
function fechaHoy() {
  return new Date().toLocaleDateString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).split("/").reverse().join("-");
}

// "DD/MM/YY" o "DD/MM/AAAA" → "AAAA-MM-DD" (tira error si el formato no es válido)
function convertirFecha(fechaExcel) {
  const partes = fechaExcel.toString().split("/");
  if (partes.length !== 3) throw new Error(`Formato de fecha inválido: ${fechaExcel}`);
  const [dia, mes, anio] = partes;
  const anioCompleto = anio.length === 2 ? `20${anio}` : anio;
  return `${anioCompleto}-${mes.padStart(2, "0")}-${dia.padStart(2, "0")}`;
}

// Fecha que trae el NOMBRE del archivo, que es la única pista de fecha que publica CAFCI además
// de la celda E12: la respuesta la manda en Content-Disposition...
//   attachment; filename="20261019_Planilla_Diaria_A.xlsx"
// ...y los .xlsx que se guardan a mano en historico/ suelen usar ese mismo nombre. Devuelve
// "DD/MM/AAAA" (el formato de E12, para poder comparar con convertirFecha) o null si no hay
// ninguna fecha reconocible en el texto.
function fechaDelNombre(nombre) {
  if (!nombre) return null;
  const partes = /(\d{4})(\d{2})(\d{2})/.exec(String(nombre));
  if (!partes) return null;
  const [, anio, mes, dia] = partes;
  if (+mes < 1 || +mes > 12 || +dia < 1 || +dia > 31) return null;
  return `${dia}/${mes}/${anio}`;
}

// "24/12/26" o "24/12/2026": el formato de las fechas del Excel de CAFCI
const RE_FECHA = /^\d{1,2}\/\d{1,2}\/(\d{2}|\d{4})$/;
function esFecha(v) {
  return typeof v === "string" && RE_FECHA.test(v.trim());
}

// Fila del encabezado: la única que arranca con "Fondo" (el nombre del fondo) en la columna A.
// Devuelve -1 si no aparece: el archivo no es una planilla.
const MAX_BUSQUEDA_ENCABEZADO = 40;
function buscarFilaEncabezado(filas) {
  const tope = Math.min(filas.length, MAX_BUSQUEDA_ENCABEZADO);
  for (let i = 0; i < tope; i++) {
    const fila = filas[i];
    if (fila && typeof fila[0] === "string" && fila[0].trim().toLowerCase() === "fondo") return i;
  }
  return -1;
}

// Primera celda con forma de fecha en la columna `col`, buscando desde la fila `desde`.
function primeraFecha(filas, col, desde) {
  for (let i = desde; i < filas.length; i++) {
    const v = filas[i] && filas[i][col];
    if (esFecha(v)) return String(v).trim();
  }
  return null;
}

function leerExcel(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const hoja = workbook.Sheets[workbook.SheetNames[0]];
  const filas = XLSX.utils.sheet_to_json(hoja, { header: 1 });

  const filaEncabezado = buscarFilaEncabezado(filas);
  if (filaEncabezado < 0) {
    // No es la planilla: se devuelve vacío y `validarPlanilla` avisa con el motivo de siempre.
    return {
      fechaArchivo: null,
      referencias: {
        valor_fecha_anterior: null,
        variacion_fecha1: null,
        variacion_fecha2: null,
        variacion_fecha3: null,
        patrimonio_fecha_anterior: null,
      },
      listado_fondos: [],
    };
  }

  // El encabezado son dos filas: los grupos (la de arriba) y los sub-encabezados con las fechas
  // de referencia (la de abajo).
  const encabezado1 = filas[filaEncabezado];
  const encabezado2 = filas[filaEncabezado + 1] || [];

  // Las 5 fechas de referencia son los sub-encabezados de las columnas G, J, K, L y P (índices
  // 6, 9, 10, 11 y 15): las dos versiones de la planilla las tienen en la misma columna.
  const referencias = {
    valor_fecha_anterior: encabezado2[6] || null,
    variacion_fecha1: encabezado2[9] || null,
    variacion_fecha2: encabezado2[10] || null,
    variacion_fecha3: encabezado2[11] || null,
    patrimonio_fecha_anterior: encabezado2[15] || null,
  };

  // El encabezado se recorre con un for (no con map/forEach) a propósito: sheet_to_json
  // devuelve arrays con HUECOS en las celdas vacías (y los merges NO se propagan) y
  // map/forEach SALTEAN los huecos, con lo que las columnas a la derecha de un grupo se
  // perderían en silencio. Se recorre hasta el ancho MAYOR de las dos filas de encabezado,
  // porque cada fila de sheet_to_json termina en su última celda con valor (no en el ancho
  // real de la planilla).
  const ancho = Math.max(encabezado1.length, encabezado2.length);
  let grupoActual = "";
  const columnas = [];
  for (let i = 0; i < ancho; i++) {
    const col = encabezado1[i];
    if (col && col.toString().trim() !== "") {
      grupoActual = col.toString().trim();
    }
    const sub = encabezado2[i];
    columnas[i] = sub && sub.toString().trim() !== ""
      ? `${grupoActual}_${sub.toString().trim()}`
      : grupoActual;
  }

  // Fecha del archivo: la de la columna E (la "Fecha" de la planilla; el layout anterior la traía
  // como celda suelta en E12). Se busca el primer valor con forma de fecha: la copia de la CNV
  // viene corrida una fila, así que esa celda cae en E11 en vez de E12.
  const colFecha = columnas.indexOf("Fecha") >= 0 ? columnas.indexOf("Fecha") : 4;
  const fechaArchivo = primeraFecha(filas, colFecha, filaEncabezado + 2);

  const listado_fondos = [];
  let categoriaActual = null;

  for (let i = filaEncabezado + 2; i < filas.length; i++) {
    const fila = filas[i];
    if (!fila || fila.length === 0) continue;

    const valoresNoVacios = fila.filter((v) => v !== undefined && v !== "");
    if (valoresNoVacios.length === 1 && fila[0] !== undefined && fila[0] !== "") {
      // Fila con un solo valor en la columna A: encabeza una categoría nueva. Las que no tengan
      // fondos debajo (leyendas, notas al pie) se descartan al final. El valor tiene que estar en
      // la columna A: una fila suelta en otra columna no es una categoría.
      categoriaActual = { categoria_fondo: String(fila[0]).trim(), fondos: [] };
      listado_fondos.push(categoriaActual);
      continue;
    }

    if (!categoriaActual) continue;

    const fondo = {};
    columnas.forEach((col, idx) => {
      if (col) fondo[col] = fila[idx] ?? null;
    });

    // Sólo aceptamos filas que tengan nombre de fondo: descarta leyendas y filas sueltas
    const nombre = fondo["Fondo"];
    if (typeof nombre !== "string" || nombre.trim() === "") continue;

    categoriaActual.fondos.push(fondo);
  }

  // Las leyendas del Excel (advertencias, notas al pie, "(*) Determinación…") quedan como
  // categorías SIN fondos. No aportan datos y ensucian la respuesta: no las guardamos.
  return {
    fechaArchivo,
    referencias,
    listado_fondos: listado_fondos.filter((c) => c.fondos.length > 0),
  };
}

// Valida que la planilla tenga sentido ANTES de guardarla: evita guardar un archivo vacío o
// incompleto (p. ej. si CAFCI publica una planilla a medio generar). Tira error con el motivo.
function validarPlanilla({ fechaArchivo, listado_fondos }, minimo) {
  const min = Number(minimo || process.env.MIN_FONDOS || 1000);
  if (!fechaArchivo) throw new Error("El Excel no trae la fecha del archivo (celda E12)");
  if (!Array.isArray(listado_fondos) || listado_fondos.length === 0) {
    throw new Error("El Excel no tiene categorías");
  }
  const total = listado_fondos.reduce((s, c) => s + c.fondos.length, 0);
  if (total < min) {
    throw new Error(`Planilla sospechosa: ${total} fondos en ${listado_fondos.length} categorías (mínimo exigido: ${min}). No se guarda.`);
  }
  return total;
}

module.exports = { leerExcel, fechaHoy, convertirFecha, fechaDelNombre, validarPlanilla };
