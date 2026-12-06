/**
 * Version de la aplicacion, derivada de git.
 *
 * Son dos numeros con dos trabajos distintos:
 *
 *  - El NOMBRE (v5.1) es lo que se lee. Sale del ultimo commit que lleva un
 *    nombre de version por titulo, que es como se marcan aqui las versiones:
 *    escribirlo tambien en package.json era escribir lo mismo dos veces, y las
 *    dos copias acabaron diciendo cosas distintas (los commits iban por la v5.1
 *    con package.json todavia en la 4.8.0).
 *  - El CODIGO (1018) es lo que compara Android, y sale de contar los commits,
 *    asi que sube solo y nunca retrocede. Es lo unico que decide si una release
 *    es una actualizacion: por eso cualquier version instalada, por vieja que
 *    sea, puede saltar DIRECTAMENTE a la ultima publicada. No hay cadena de
 *    actualizaciones intermedias que seguir ni nada que se pueda quedar a
 *    medias por el camino.
 *
 * La MISMA formula vive en android/app/build.gradle. Tiene que ser identica: la
 * app compara su propio versionCode con el de la ultima release publicada, y si
 * los dos numeros no se calculan igual, o se ofrece una actualizacion que ya
 * esta instalada, o no se ofrece ninguna nunca.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Las versiones anteriores a la publicacion automatica llegaron a mano hasta el
 * 430, muy por encima del numero de commits. Sin esta base la primera release
 * automatica saldria por debajo de lo ya instalado y Android no la aceptaria.
 */
export const VERSION_CODE_BASE = 1000

export function commitCount() {
  try {
    return Number.parseInt(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      10,
    )
  } catch {
    // Sin git (compilando desde un zip) la version sale como la base.
    return 0
  }
}

/**
 * Un titulo de commit que ES un nombre de version: "v5.1", "v5", "4.9".
 *
 * Se exige que sean solo digitos y puntos precisamente para poder distinguirlo
 * de un commit normal ("arreglar el mapa"), que no marca ninguna version.
 */
export function versionFromSubject(subject) {
  const match = /^v?(\d+(?:\.\d+)*)$/.exec(String(subject ?? '').trim())
  return match ? match[1] : null
}

/**
 * Nombre de la version: el del ultimo commit que lo lleve por titulo.
 *
 * Se mira hacia atras y no solo la punta porque despues de marcar la v5.1
 * pueden venir commits normales: la version sigue siendo la 5.1 —con un
 * versionCode mayor, que es lo que hace que la actualizacion se ofrezca— hasta
 * que un commit nuevo la renombre.
 */
/** Tope de Y y Z: cada uno va de 0 a 10. */
export const VERSION_DIGIT_MAX = 10

/**
 * Avanza Z `steps` veces con el formato X.Y.Z (norma de Iván, 2026-12-06):
 *
 *  - cada commit publicado (commit y push a main) suma 1 a Z;
 *  - Y y Z van de 0 a 10; al pasar de 10 vuelven a 0 y suman 1 a la cifra de
 *    su izquierda (7.9.10 → 7.10.0, 7.10.10 → 8.0.0).
 *
 * Es contar en base 11 con Y y Z como las dos cifras de la derecha. El nombre
 * solo se lee: lo que decide si hay actualizacion sigue siendo el versionCode
 * de la etiqueta, asi que las etiquetas antiguas vX.Y-bNNNN se siguen
 * comparando igual.
 */
export function bumpVersion(base, steps) {
  const [x = 0, y = 0, z = 0] = String(base).split('.').map((part) => Number.parseInt(part, 10) || 0)
  const radix = VERSION_DIGIT_MAX + 1
  const total = y * radix + z + Math.max(0, steps)
  const carryY = Math.floor(total / radix)
  return `${x + Math.floor(carryY / radix)}.${carryY % radix}.${total % radix}`
}

export function commitVersionName(limit = 200) {
  try {
    const log = execFileSync('git', ['log', `-${limit}`, '--pretty=%s'], {
      cwd: root,
      encoding: 'utf8',
    })

    // El ultimo commit titulado con la version fija la base; cada commit
    // posterior (un commit y push a main) avanza Z una unidad.
    const subjects = log.split('\n')
    for (let index = 0; index < subjects.length; index += 1) {
      const name = versionFromSubject(subjects[index])
      if (name) {
        return bumpVersion(name, index)
      }
    }
  } catch {
    /* sin git: se cae a package.json */
  }

  return null
}

export function resolveVersion() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const count = commitCount()
  // package.json es solo la red de seguridad: compilando desde un zip, sin
  // historia de git, no hay commit del que sacar el nombre.
  const versionName = commitVersionName() ?? pkg.version

  return {
    versionName,
    versionCode: VERSION_CODE_BASE + (Number.isFinite(count) ? count : 0),
    /** Etiqueta de la release; de ella saca la app el versionCode publicado. */
    tag: `v${versionName}-b${VERSION_CODE_BASE + (Number.isFinite(count) ? count : 0)}`,
  }
}
