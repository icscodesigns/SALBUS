import { esc, icon } from './ui'

/**
 * Aviso legal, privacidad, fuentes de datos y licencias.
 *
 * Es una hoja inferior (la misma que usan las demás: `.sheet`) con dos vistas
 * que se alternan arriba. El texto es largo, así que la hoja no se desplaza
 * entera: la cabecera y el selector se quedan quietos y solo el cuerpo hace
 * scroll (`.legal-scroll`).
 *
 * Lo que dice aquí es lo que el código hace de verdad. Si se añade una
 * conexión nueva (otro dominio al que llegue la IP del usuario), hay que
 * añadirla a `THIRD_PARTIES` y a PRIVACY.md.
 */

export type LegalView = 'aviso' | 'licencias'

const REPO_URL = 'https://github.com/icsdesigns/BUS-SALAMANCA'
const ISSUES_URL = `${REPO_URL}/issues`
const PRIVACY_URL = `${REPO_URL}/blob/main/PRIVACY.md`
const THIRD_PARTY_URL = `${REPO_URL}/blob/main/THIRD-PARTY.md`

/**
 * Enlace externo. `target="_blank"` + `rel` para que en el navegador no
 * sustituya a la app y en Android se abra en el navegador del teléfono.
 * Nunca se enlaza a un dominio de `allowNavigation` (capacitor.config.ts):
 * ese se abriría DENTRO del WebView y se perdería la app.
 */
function link(href: string, label: string): string {
  return `<a class="legal-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`
}

/** Dominios que reciben la IP del usuario, y cuándo. Verificado contra el código. */
const THIRD_PARTIES: Array<{ host: string, who: string, what: string }> = [
  {
    host: 'salamancadetransportes.com',
    who: 'Salamanca de Transportes',
    what: 'Tiempos de llegada. Se consulta al desplegar una parada o abrir su ficha, y desde segundo plano si tienes activo un aviso de próximo bus o una medición de puntualidad. Se envía el código de la parada, no tu ubicación.',
  },
  {
    host: 'tile.openstreetmap.org',
    who: 'Fundación OpenStreetMap',
    what: 'Imágenes del mapa. Solo con un mapa abierto: los servidores ven qué zona del mapa se descarga, no tu posición GPS.',
  },
  {
    host: 'files.mobilitydatabase.org',
    who: 'Mobility Database',
    what: 'Horario programado (GTFS) del operador. Se descarga al abrir la app cuando el guardado caduca o tiene unos días, o al pulsar «Buscar horario nuevo».',
  },
  {
    host: 'opendata.aytosalamanca.es',
    who: 'Ayuntamiento de Salamanca',
    what: 'Cortes de tráfico (portal de datos abiertos). Se descargan al abrir la app o volver a ella, solo si ya toca renovarlos.',
  },
  {
    host: 'api.github.com y github.com',
    who: 'GitHub',
    what: 'Comprobar si hay una versión nueva y descargarla. La comprobación se hace al abrir la app, al volver a ella y al pulsar «Buscar actualización».',
  },
]

const LICENCES: Array<{ name: string, licence: string, what: string, href: string }> = [
  {
    name: 'Leaflet',
    licence: 'BSD-2-Clause',
    what: 'Biblioteca de mapas interactivos.',
    href: 'https://leafletjs.com/',
  },
  {
    name: 'PapaParse',
    licence: 'MIT',
    what: 'Lectura de los ficheros CSV del horario.',
    href: 'https://www.papaparse.com/',
  },
  {
    name: 'JSZip',
    licence: 'MIT o GPL-3.0 (se usa con MIT)',
    what: 'Apertura del paquete de horario (ZIP).',
    href: 'https://stuk.github.io/jszip/',
  },
  {
    name: 'Capacitor',
    licence: 'MIT',
    what: 'Puente entre la aplicación web y Android.',
    href: 'https://capacitorjs.com/',
  },
  {
    name: 'AndroidX y Apache Cordova Android',
    licence: 'Apache-2.0',
    what: 'Bibliotecas de Android sobre las que se ejecuta la aplicación.',
    href: 'https://www.apache.org/licenses/LICENSE-2.0',
  },
  {
    name: 'OpenStreetMap',
    licence: 'ODbL 1.0',
    what: 'Datos del mapa y callejero para las rutas a pie.',
    href: 'https://www.openstreetmap.org/copyright',
  },
]

function section(title: string, body: string): string {
  return `
    <section class="legal-section">
      <h4 class="legal-h">${esc(title)}</h4>
      ${body}
    </section>
  `
}

function renderAviso(): string {
  return `
    <div class="notice legal-notice">
      ${icon('warn')}
      <span><strong>SALBUS es una aplicación no oficial.</strong> No está afiliada, patrocinada
      ni respaldada por Salamanca de Transportes ni por el Ayuntamiento de Salamanca. Los
      nombres y datos de esas entidades se citan solo para indicar de dónde proceden los datos.</span>
    </div>

    ${section(
      'Sin garantía',
      `<p>Los tiempos de llegada son estimaciones de terceros y los horarios son los programados:
       el autobús real puede adelantarse, retrasarse o no pasar. SALBUS no garantiza que los
       datos sean exactos, estén completos o estén disponibles en todo momento, y no se
       responsabiliza de las decisiones que se tomen a partir de ellos. La aplicación se ofrece
       «tal cual», sin garantías de ningún tipo.</p>`,
    )}

    ${section(
      'Responsable y contacto',
      `<p>Responsable del tratamiento: <strong>icscodesings</strong>, autor de SALBUS. Para
       cualquier consulta o para ejercer tus derechos, abre una incidencia en
       ${link(ISSUES_URL, 'github.com/icsdesigns/BUS-SALAMANCA/issues')}. No hay otro canal
       de contacto: SALBUS no tiene cuentas ni servidores propios.</p>`,
    )}

    ${section(
      'Qué datos se tratan',
      `<ul class="legal-list">
         <li><strong>Ubicación</strong> (aproximada o precisa, si das permiso): solo se usa en el
         teléfono para mostrar las paradas cercanas, la más próxima en Inicio, tu posición en el
         mapa y, en la función experimental de rutas, el punto de partida. No se envía a ningún
         servidor ni se guarda.</li>
         <li><strong>Paradas guardadas, nombres que les pones, avisos, ajustes y registro de
         eventos</strong>: se guardan únicamente en tu dispositivo (y en la copia de seguridad de
         Android, si la tienes activada). Desinstalar la app los borra del teléfono.</li>
         <li><strong>Sin cuentas, sin publicidad, sin analítica ni rastreadores.</strong></li>
       </ul>`,
    )}

    ${section(
      'Quién recibe tu dirección IP',
      `<p>Al pedir datos a Internet, cada servicio ve tu dirección IP y el dato que pides.
       SALBUS se conecta solo a estos:</p>
       <ul class="legal-hosts">
         ${THIRD_PARTIES.map(
           (item) => `
             <li>
               <span class="legal-host">${esc(item.host)}</span>
               <span class="legal-host-who">${esc(item.who)}</span>
               <span class="legal-host-what">${esc(item.what)}</span>
             </li>`,
         ).join('')}
       </ul>
       <p class="legal-small">Cada uno trata los datos según su propia política.</p>`,
    )}

    ${section(
      'Tus derechos',
      `<p>Conforme al RGPD y a la LOPDGDD puedes pedir acceso, rectificación, supresión,
       limitación, oposición y portabilidad de tus datos, y reclamar ante la Agencia Española
       de Protección de Datos (${link('https://www.aepd.es/', 'aepd.es')}). Como SALBUS no guarda
       tus datos fuera de tu teléfono, puedes borrarlos tú mismo desinstalando la app o borrando
       sus datos en los ajustes de Android.</p>
       <p>Política de privacidad completa: ${link(PRIVACY_URL, 'PRIVACY.md')}.</p>`,
    )}

    ${section(
      'Fuentes de datos',
      `<ul class="legal-list">
         <li><strong>Llegadas en tiempo real, líneas y paradas</strong>: web de Salamanca de
         Transportes.</li>
         <li><strong>Horario programado (GTFS)</strong> del operador, difundido a través de
         ${link('https://mobilitydatabase.org/', 'Mobility Database')}.</li>
         <li><strong>Cortes de tráfico</strong>: portal de datos abiertos del
         ${link('https://opendata.aytosalamanca.es/', 'Ayuntamiento de Salamanca')}.</li>
         <li><strong>Mapa y callejero</strong>: © ${link('https://www.openstreetmap.org/copyright', 'OpenStreetMap')}
         contributors, bajo licencia abierta ${link('https://opendatacommons.org/licenses/odbl/', 'ODbL')}.
         Mapa con ${link('https://leafletjs.com/', 'Leaflet')}.</li>
       </ul>
       <p class="legal-small">Datos reutilizados conforme a las condiciones de sus fuentes.</p>`,
    )}
  `
}

function renderLicencias(): string {
  return `
    <p class="legal-lead">SALBUS se apoya en software y datos abiertos. Estos son los principales:</p>
    <ul class="legal-hosts">
      ${LICENCES.map(
        (item) => `
          <li>
            <span class="legal-host">${link(item.href, item.name)}</span>
            <span class="legal-host-who">${esc(item.licence)}</span>
            <span class="legal-host-what">${esc(item.what)}</span>
          </li>`,
      ).join('')}
    </ul>
    <p>Avisos de copyright, versiones y enlaces a los textos de cada licencia:
      ${link(THIRD_PARTY_URL, 'THIRD-PARTY.md')}.</p>
    <p class="legal-small">Código de SALBUS: ${link(REPO_URL, 'github.com/icsdesigns/BUS-SALAMANCA')}.</p>
  `
}

/** Contenido de la hoja «Aviso legal y privacidad» (va dentro de `.sheet`). */
export function renderLegalSheet(view: LegalView): string {
  const tab = (id: LegalView, label: string) => `
    <button class="segmented-item" type="button" role="tab" aria-selected="${view === id}"
      data-action="legal-view" data-view="${id}">${esc(label)}</button>`

  return `
    <div class="legal-head">
      <h3 id="legal-title">Aviso legal y privacidad</h3>
      <button class="icon-btn legal-close" type="button" data-action="close-sheet" aria-label="Cerrar">${icon('close')}</button>
    </div>
    <div class="segmented legal-tabs" role="tablist" aria-label="Apartados legales">
      ${tab('aviso', 'Aviso y privacidad')}
      ${tab('licencias', 'Licencias')}
    </div>
    <div class="legal-scroll" role="tabpanel" tabindex="0" aria-labelledby="legal-title">
      ${view === 'aviso' ? renderAviso() : renderLicencias()}
    </div>
  `
}

/** Cuerpo del panel de Ajustes: resumen corto y accesos a la hoja. */
export function renderLegalSettings(): string {
  return `
    <p class="text-muted">
      SALBUS es una aplicación <strong>no oficial</strong>, sin cuentas ni servidores propios:
      tus paradas y ajustes se quedan en el teléfono.
    </p>
    <button class="btn btn-primary btn-block" type="button" data-action="open-legal" data-view="aviso">
      ${icon('info')} Aviso legal y privacidad
    </button>
    <button class="btn btn-secondary btn-block" type="button" data-action="open-legal" data-view="licencias">
      ${icon('list')} Licencias de código abierto
    </button>
  `
}

/** Aviso corto y visible para Info (y otras pantallas de consulta). */
export function renderLegalNotice(): string {
  return `
    <div class="notice legal-inline">
      ${icon('info')}
      <span>
        <strong>App no oficial</strong>, sin relación con Salamanca de Transportes ni con el
        Ayuntamiento de Salamanca. Los tiempos son estimaciones de terceros y los horarios
        son los programados, sin garantía de exactitud ni disponibilidad.
        <button class="legal-inline-btn" type="button" data-action="open-legal" data-view="aviso">Aviso legal</button>
      </span>
    </div>
  `
}
