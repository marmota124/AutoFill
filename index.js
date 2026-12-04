const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const pdfParseModule = require("pdf-parse");
const mammoth = require("mammoth");
const mysql = require("mysql2/promise");

const app = express();

require("dotenv").config();

const PORT = process.env.PORT || 3000;

const DB_CONFIG = {
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "lector_documentos",
};

const TABLAS_PERMITIDAS = new Set(["curps", "actas_nacimiento"]);

const uploadDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const upload = multer({ dest: uploadDir });

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// --- LÓGICA DE EXTRACCIÓN Y BASE DE DATOS ---

async function extraerTexto(rutaArchivo, nombreOriginal) {
  const ext = path.extname(nombreOriginal).toLowerCase();

  if (ext === ".pdf") {
    const buffer = fs.readFileSync(rutaArchivo);
    if (typeof pdfParseModule === "function") {
      const data = await pdfParseModule(buffer);
      return { texto: data.text || "", tipoArchivo: "PDF" };
    }
    if (typeof pdfParseModule.default === "function") {
      const data = await pdfParseModule.default(buffer);
      return { texto: data.text || "", tipoArchivo: "PDF" };
    }
    if (typeof pdfParseModule.PDFParse === "function") {
      const parser = new pdfParseModule.PDFParse({ data: buffer });
      try {
        const data = await parser.getText();
        return { texto: data.text || "", tipoArchivo: "PDF" };
      } finally {
        if (typeof parser.destroy === "function") await parser.destroy();
      }
    }
    throw new Error("No se encontró una función compatible en pdf-parse");
  }

  if (ext === ".docx") {
    const { value } = await mammoth.extractRawText({ path: rutaArchivo });
    return { texto: value || "", tipoArchivo: "DOCX" };
  }

  throw new Error(`Formato no soportado: ${ext}. Solo se permiten .pdf y .docx`);
}

function detectarTipoDocumento(texto) {
  if (
    /acta\s+de\s+nacimiento|datos\s+de\s+la\s+persona\s+registrada|oficial[ií]a|libro\s*[:\-]?\s*\d+/i.test(
      texto
    )
  ) {
    return "ACTA_NACIMIENTO";
  }
  if (
    /constancia\s+de\s+la\s+clave\s+[uú]nica\s+de\s+registro\s+de\s+poblaci[oó]n|renapo|curp\s+certificada/i.test(
      texto
    )
  ) {
    return "CURP";
  }
  return "DESCONOCIDO";
}

function calcularEdadDesdeFecha(anio, mes, dia) {
  const hoy = new Date();
  let edad = hoy.getFullYear() - anio;
  if (hoy.getMonth() + 1 < mes || (hoy.getMonth() + 1 === mes && hoy.getDate() < dia)) {
    edad--;
  }
  return edad >= 0 && edad <= 130 ? edad : null;
}

function calcularEdadDesdeCurp(curp) {
  if (!curp || curp.length < 10) return null;
  const yy = Number(curp.slice(4, 6));
  const mm = Number(curp.slice(6, 8));
  const dd = Number(curp.slice(8, 10));
  const siglo = yy > new Date().getFullYear() % 100 ? 1900 : 2000;
  return calcularEdadDesdeFecha(siglo + yy, mm, dd);
}

function extraerNombreActa(textoLimpio) {
  const paterno = textoLimpio.match(
    /(?:primer\s+apellido|apellido\s+paterno)\s*[:\-]?\s*([A-ZÁÉÍÓÚÑ]+(?:\s+[A-ZÁÉÍÓÚÑ]+)?)/i
  );
  const materno = textoLimpio.match(
    /(?:segundo\s+apellido|apellido\s+materno)\s*[:\-]?\s*([A-ZÁÉÍÓÚÑ]+(?:\s+[A-ZÁÉÍÓÚÑ]+)?)/i
  );
  const nombres = textoLimpio.match(
    /(?:nombre\s*\(s\)|nombre\s+completo|persona\s+registrada)\s*[:\-]?\s*([A-ZÁÉÍÓÚÑ]+(?:\s+[A-ZÁÉÍÓÚÑ]+){0,3})/i
  );

  if (nombres && paterno) {
    return [nombres[1], paterno[1], materno ? materno[1] : ""]
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (nombres && nombres[1].trim().split(/\s+/).length >= 2) {
    return nombres[1].replace(/\s+/g, " ").trim();
  }
  return null;
}

function extraerDatosActa(textoLimpio, curp, nombreManual) {
  const nombreExtraido = extraerNombreActa(textoLimpio);
  const nombre_completo = nombreManual || nombreExtraido;

  const fechaMatch = textoLimpio.match(
    /(?:fecha\s+de\s+nacimiento\s*[:\-]?\s*)?(\d{2})[\/\-](\d{2})[\/\-](\d{4})/i
  );
  const fecha_nacimiento = fechaMatch
    ? `${fechaMatch[1]}/${fechaMatch[2]}/${fechaMatch[3]}`
    : null;

  const edad = fechaMatch
    ? calcularEdadDesdeFecha(
        Number(fechaMatch[3]),
        Number(fechaMatch[2]),
        Number(fechaMatch[1])
      )
    : calcularEdadDesdeCurp(curp);

  const sexoMatch = textoLimpio.match(
    /sexo\s*[:\-]?\s*(hombre|mujer|masculino|femenino)/i
  );
  const lugarMatch = textoLimpio.match(
    /(?:lugar\s+de\s+nacimiento|entidad\s+de\s+registro)\s*[:\-]?\s*([^\r\n]{3,60})/i
  );

  return {
    nombre_completo,
    fecha_nacimiento,
    edad,
    sexo: sexoMatch ? sexoMatch[1].toUpperCase() : null,
    lugar_nacimiento: lugarMatch ? lugarMatch[1].replace(/\s+/g, " ").trim() : null,
    curp,
  };
}

async function guardarEnTablaCorrespondiente(
  nombreArchivo,
  tipoArchivo,
  texto,
  nombreManualRaw
) {
  const textoLimpio = texto.replace(/\r/g, "");
  const tipoDocumento = detectarTipoDocumento(textoLimpio);
  const nombreManual =
    typeof nombreManualRaw === "string" && nombreManualRaw.trim().length > 0
      ? nombreManualRaw.replace(/\s+/g, " ").trim()
      : null;

  if (tipoDocumento === "DESCONOCIDO") {
    return {
      guardado: false,
      motivo: "No se pudo identificar si el documento es una CURP o un Acta de Nacimiento.",
      tipoDocumento,
      datos: null,
    };
  }

  const curpMatch = textoLimpio.match(/\b[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d\b/i);
  const curp = curpMatch ? curpMatch[0].trim().toUpperCase() : null;

  const connection = await mysql.createConnection(DB_CONFIG);

  try {
    if (tipoDocumento === "CURP") {
      const edad = calcularEdadDesdeCurp(curp);
      const datos = {
        nombre_completo: nombreManual,
        curp,
        edad,
      };

      // Duplicidad evaluada ÚNICAMENTE por CURP (cuando exista)
      if (curp) {
        const [existentes] = await connection.execute(
          `SELECT id, nombre_archivo, nombre_completo
           FROM curps
           WHERE curp = ?
           LIMIT 1`,
          [curp]
        );

        if (existentes.length > 0) {
          return {
            guardado: false,
            duplicado: true,
            tabla: "curps",
            id: existentes[0].id,
            archivoOriginal: existentes[0].nombre_archivo,
            tipoDocumento,
            datos,
          };
        }
      }

      const [res] = await connection.execute(
        `INSERT INTO curps (nombre_archivo, tipo_archivo, nombre_completo, curp, edad)
         VALUES (?, ?, ?, ?, ?)`,
        [nombreArchivo, tipoArchivo, nombreManual, curp, edad]
      );

      return {
        guardado: true,
        duplicado: false,
        tabla: "curps",
        id: res.insertId,
        tipoDocumento,
        datos,
      };
    }

    // ACTA_NACIMIENTO
    const datos = extraerDatosActa(textoLimpio, curp, nombreManual);

    // Duplicidad evaluada ÚNICAMENTE por CURP (cuando exista)
    if (curp) {
      const [existentes] = await connection.execute(
        `SELECT id, nombre_archivo
         FROM actas_nacimiento
         WHERE curp = ?
         LIMIT 1`,
        [curp]
      );

      if (existentes.length > 0) {
        return {
          guardado: false,
          duplicado: true,
          tabla: "actas_nacimiento",
          id: existentes[0].id,
          archivoOriginal: existentes[0].nombre_archivo,
          tipoDocumento,
          datos,
        };
      }
    }

    const [res] = await connection.execute(
      `INSERT INTO actas_nacimiento
        (nombre_archivo, tipo_archivo, nombre_completo, fecha_nacimiento, edad, sexo, lugar_nacimiento, curp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nombreArchivo,
        tipoArchivo,
        datos.nombre_completo,
        datos.fecha_nacimiento,
        datos.edad,
        datos.sexo,
        datos.lugar_nacimiento,
        datos.curp,
      ]
    );

    return {
      guardado: true,
      duplicado: false,
      tabla: "actas_nacimiento",
      id: res.insertId,
      tipoDocumento,
      datos,
    };
  } finally {
    await connection.end();
  }
}

// --- RUTAS DE LA API WEB ---

app.post("/api/procesar", upload.single("documento"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No se recibió ningún archivo." });
  }

  try {
    const { texto, tipoArchivo } = await extraerTexto(
      req.file.path,
      req.file.originalname
    );
    const resultado = await guardarEnTablaCorrespondiente(
      req.file.originalname,
      tipoArchivo,
      texto,
      req.body?.nombreManual
    );
    res.json(resultado);
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
  }
});

app.get("/api/registros", async (req, res) => {
  const connection = await mysql.createConnection(DB_CONFIG);
  try {
    const [curps] = await connection.execute("SELECT * FROM curps ORDER BY id DESC");
    const [actas] = await connection.execute(
      "SELECT * FROM actas_nacimiento ORDER BY id DESC"
    );
    res.json({ curps, actas });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    await connection.end();
  }
});

// Eliminar un registro por tabla e ID
app.delete("/api/registros/:tabla/:id", async (req, res) => {
  const { tabla, id } = req.params;
  const idNum = Number(id);

  if (!TABLAS_PERMITIDAS.has(tabla)) {
    return res.status(400).json({ error: "Tabla no válida." });
  }
  if (!Number.isInteger(idNum) || idNum <= 0) {
    return res.status(400).json({ error: "ID no válido." });
  }

  const connection = await mysql.createConnection(DB_CONFIG);
  try {
    const [result] = await connection.execute(
      `DELETE FROM ${tabla} WHERE id = ?`,
      [idNum]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Registro no encontrado." });
    }
    res.json({ eliminado: true, tabla, id: idNum });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    await connection.end();
  }
});

app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});