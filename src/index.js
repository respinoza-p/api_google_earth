import 'dotenv/config';
import express from 'express';
import ee from '@google/earthengine';
import fs from 'node:fs';

const app = express();
app.use(express.json());

/** ========== Autenticación a Google Earth Engine ========== */
async function initEarthEngine() {
  // Modo A: JSON en ruta (GOOGLE_APPLICATION_CREDENTIALS)
  const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

  if (keyPath && fs.existsSync(keyPath)) {
    const privateKey = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    await new Promise((resolve, reject) => {
      ee.data.authenticateViaPrivateKey(
        privateKey,
        () => {
          ee.initialize(
            null,
            null,
            () => resolve(),
            (err) => reject(err)
          );
        },
        (err) => reject(err)
      );
    });
    console.log('✅ Earth Engine inicializado (via JSON).');
    return;
  }

  // Modo B: variables de entorno EE_CLIENT_EMAIL + EE_PRIVATE_KEY
  const clientEmail = process.env.EE_CLIENT_EMAIL;
  let privateKey = process.env.EE_PRIVATE_KEY;

  if (!clientEmail || !privateKey) {
    throw new Error(
      'No se encontraron credenciales. Define GOOGLE_APPLICATION_CREDENTIALS o EE_CLIENT_EMAIL + EE_PRIVATE_KEY.'
    );
  }

  // Normalizar saltos de línea en la llave
  privateKey = privateKey.replace(/\\n/g, '\n');

  const privateKeyObj = {
    client_email: clientEmail,
    private_key: privateKey,
  };

  await new Promise((resolve, reject) => {
    ee.data.authenticateViaPrivateKey(
      privateKeyObj,
      () => {
        ee.initialize(
          null,
          null,
          () => resolve(),
          (err) => reject(err)
        );
      },
      (err) => reject(err)
    );
  });
  console.log('✅ Earth Engine inicializado (via env).');
}

/** Helpers promisificados para URLs */
function getDownloadURL(image, params) {
  return new Promise((resolve, reject) => {
    image.getDownloadURL(params, (url, err) => {
      if (err) reject(err);
      else resolve(url);
    });
  });
}
function getThumbURL(image, params) {
  return new Promise((resolve, reject) => {
    image.getThumbURL(params, (url, err) => {
      if (err) reject(err);
      else resolve(url);
    });
  });
}
function getInfo(eeObject) {
  return new Promise((resolve, reject) => {
    eeObject.getInfo((res, err) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

/** ========== Lógica de consulta MODIS LST (día) anual ========== */
function buildAnnualMeanLSTImage({ year, rect }) {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;

  const collection = ee
    .ImageCollection('MODIS/061/MOD11A1')
    .filterDate(start, end)
    .filterBounds(rect)
    .select('LST_Day_1km');

  // Promedio anual, escala MODIS 0.02K, Kelvin->°C
  const lstC = collection.mean().multiply(0.02).subtract(273.15).rename('LST_C');
  return lstC;
}

/** ========== Endpoint ========== */
/**
 * GET /api/modis/lst
 * Query:
 *  - year: número (ej: 2020) [obligatorio]
 *  - west, south, east, north: bbox opcional. Por defecto: [-72.5, -30.0, -68.0, -18.0]
 *  - scale: metros por pixel (default 1000)
 *  - png: true/false (default true) => devuelve URL preview PNG
 *  - geotiff: true/false (default true) => devuelve URL de descarga GeoTIFF
 */
app.get('/api/modis/lst', async (req, res) => {
  try {
    const year = parseInt(req.query.year, 10);
    if (Number.isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Parámetro "year" inválido. Ej: 2020' });
    }

    const west = req.query.west ? parseFloat(req.query.west) : -72.5;
    const south = req.query.south ? parseFloat(req.query.south) : -30.0;
    const east = req.query.east ? parseFloat(req.query.east) : -68.0;
    const north = req.query.north ? parseFloat(req.query.north) : -18.0;

    if ([west, south, east, north].some((v) => Number.isNaN(v))) {
      return res.status(400).json({ error: 'Parámetros de bbox inválidos.' });
    }
    const rect = ee.Geometry.Rectangle([west, south, east, north], null, false);

    const scale = req.query.scale ? parseInt(req.query.scale, 10) : 1000;
    const wantPNG = req.query.png !== 'false';
    const wantGTiff = req.query.geotiff !== 'false';

    // Construir imagen anual (°C)
    const img = buildAnnualMeanLSTImage({ year, rect });

    // Estadísticos sobre el bbox
    const reducer = ee.Reducer.mean().combine({
      reducer2: ee.Reducer.minMax(),
      sharedInputs: true,
    });

    const stats = await getInfo(
      img.reduceRegion({
        reducer,
        geometry: rect,
        scale,
        maxPixels: 1e13,
        bestEffort: true,
      })
    );

    // URLs
    let geotiffUrl = null;
    let pngUrl = null;

    if (wantGTiff) {
      geotiffUrl = await getDownloadURL(img, {
        name: `MODIS_LST_${year}_day_mean_C`,
        region: rect,
        scale,
        crs: 'EPSG:4326',
        format: 'GEO_TIFF',
      });
    }

    if (wantPNG) {
      pngUrl = await getThumbURL(img, {
        region: rect,
        scale,
        crs: 'EPSG:4326',
        format: 'png',
        min: 0,
        max: 40,
        palette: ['blue', 'green', 'yellow', 'orange', 'red'],
      });
    }

    return res.json({
      query: { year, bbox: { west, south, east, north }, scale },
      band: 'LST_C (°C)',
      stats: {
        mean_C: stats?.LST_C_mean ?? null,
        min_C: stats?.LST_C_min ?? null,
        max_C: stats?.LST_C_max ?? null,
      },
      downloads: {
        geotiff: geotiffUrl,
        png: pngUrl,
      },
      notes: [
        'Fuente: MODIS/061/MOD11A1 (Terra) LST_Day_1km',
        'Transformación: valor * 0.02 (K) - 273.15 => °C',
        'Los valores se calcularon promediando todas las imágenes del año sobre el bbox.',
      ],
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      error: 'Error procesando la solicitud.',
      details: String(err?.message || err),
    });
  }
});

/** Arranque */
const port = process.env.PORT || 3000;
initEarthEngine()
  .then(() => {
    app.listen(port, () => {
      console.log(`🚀 API lista en http://localhost:${port}`);
    });
  })
  .catch((err) => {
    console.error('❌ No se pudo inicializar Earth Engine:', err);
    process.exit(1);
  });