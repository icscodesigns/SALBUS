import { defineConfig } from 'vite'

// @ts-expect-error -- utilidad en JavaScript, compartida con el workflow.
import { resolveVersion } from './tools/version.mjs'

const version = resolveVersion()

/**
 * En Android la app llama directamente a la web oficial mediante CapacitorHttp,
 * que no esta sujeto a CORS. En el navegador (npm run dev) si lo esta, asi que se
 * enruta por este proxy, que ademas inyecta el User-Agent de navegador que la
 * fuente oficial exige (sin el responde 403).
 */
export default defineConfig({
  /*
   * La app necesita saber SU PROPIO versionCode para compararlo con el de la
   * ultima release publicada. Se inyecta en el bundle desde la misma formula
   * que usa Gradle (tools/version.mjs), porque si los dos numeros no coinciden
   * el aviso de actualizacion se equivoca en las dos direcciones posibles.
   */
  define: {
    __APP_VERSION__: JSON.stringify(version.versionName),
    __APP_VERSION_CODE__: JSON.stringify(version.versionCode),
  },
  server: {
    proxy: {
      '/api/arrivals': {
        target: 'https://salamancadetransportes.com',
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/api\/arrivals/, '/api/siri/arrivals'),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
      },
      // "Funciones avanzadas" (src/services/operator-live.ts): mismas cabeceras.
      '/api/positions': {
        target: 'https://salamancadetransportes.com',
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/api\/positions/, '/api/siri/positions'),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
      },
      '/api/lines': {
        target: 'https://salamancadetransportes.com',
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/api\/lines/, '/api/siri/lines'),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
      },
      '/api/routes': {
        target: 'https://salamancadetransportes.com',
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/api\/routes/, '/routes'),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9',
        },
      },
      // Cortes de trafico del Ayuntamiento: la fuente no manda CORS, asi que en
      // `npm run dev` se pide por aqui (en Android va directa con CapacitorHttp).
      '/api/traffic-cuts': {
        target: 'https://opendata.aytosalamanca.es',
        changeOrigin: true,
        secure: true,
        rewrite: () =>
          '/datosabiertos/catalogo/dataset/888e10b0-ec06-4c5c-a09b-d204af56edc6/resource/9d395296-d9a8-4488-8290-d6d7160a141f/download/cortes_trafico.geojson',
      },
    },
  },
  /*
   * El horario se lee en un Web Worker (`src/services/schedule.worker.ts`) que
   * se crea como `type: 'module'`: se empaqueta como modulo ES, no como IIFE.
   */
  worker: {
    format: 'es',
  },
  build: {
    // El GTFS y la red oficial se sirven como assets estaticos, no como modulos.
    assetsInlineLimit: 4096,
    chunkSizeWarningLimit: 1200,
  },
})
