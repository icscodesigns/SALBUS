#!/usr/bin/env node
/**
 * Prueba EN VIVO del detector de la pestaña Seguir: ¿se sitúa mejor al autobús
 * por su número de vehículo o por los tiempos de parada?
 *
 *   node tools/tracking-detector-live.mjs collect --minutes 25 --out <fichero.jsonl>
 *   node tools/tracking-detector-live.mjs analyze <fichero.jsonl> [--report informe.md]
 *
 * `collect` hace barridos reales contra la fuente oficial, como los hará la app:
 * la parada siguiente a la del aviso, la del aviso y las seis anteriores, una
 * petición por segundo. Para poder comparar estrategias recoge SIEMPRE la
 * ventana entera (la app para antes) y, justo antes y justo después de cada
 * barrido, la posición GPS de los autobuses de la línea: esa es la verdad contra
 * la que se mide.
 *
 * `analyze` pasa cada barrido por las estrategias de `src/services/tracking-sweep.ts`
 * (el MISMO código que usa la app), simulando dónde habría cortado cada una, y
 * cuenta aciertos por situación.
 *
 * Ritmo: una petición por segundo y, ante un 429 o el muro de Cloudflare, medio
 * minuto de pausa. Node 24 ejecuta el módulo TypeScript sin compilar.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ORIGIN = 'https://salamancadetransportes.com'
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const GAP_MS = 1000
const BEFORE = 6
const AFTER = 1

const network = JSON.parse(fs.readFileSync(path.join(root, 'public/data/network.json'), 'utf8'))
const directions = new Map()
for (const line of network.lines) {
  for (const direction of line.directions) {
    directions.set(direction.key, { lineId: line.lineId, ...direction })
  }
}

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index > 0 ? process.argv[index + 1] : fallback
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let lastRequestAt = 0
async function get(pathname) {
  const wait = lastRequestAt + GAP_MS - Date.now()
  if (wait > 0) {
    await sleep(wait)
  }
  lastRequestAt = Date.now()
  try {
    const response = await fetch(ORIGIN + pathname, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'es-ES,es;q=0.9' },
      signal: AbortSignal.timeout(12_000),
    })
    const text = await response.text()
    if (response.status === 429 || /cf-chl|challenge-platform|Just a moment/i.test(text)) {
      return { status: 'throttled', at: Date.now() }
    }
    if (!response.ok) {
      return { status: 'error', code: response.status, at: Date.now() }
    }
    return { status: 'ok', body: JSON.parse(text), at: Date.now() }
  } catch (error) {
    return { status: 'error', message: String(error?.message ?? error), at: Date.now() }
  }
}

/** Filas de la línea en una parada, como las lee la app (minutos, llegando, distancia, vehículo). */
function lineRows(body, lineId, at) {
  const seen = new Set()
  const rows = []
  for (const row of body?.data ?? []) {
    if (String(row.lineCode ?? '').trim() !== lineId) {
      continue
    }
    const expected = Date.parse(row.expectedArrival || row.aimedArrival || '')
    if (!Number.isFinite(expected)) {
      continue
    }
    const minutes = Math.max(0, Math.round((expected - at) / 60_000))
    const vehicleId = String(row.vehicleId ?? '').trim() || null
    const key = `${vehicleId ?? row.directionName}|${minutes}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    const distance = Number.parseFloat(String(row.distance ?? ''))
    const distanceMeters = Number.isFinite(distance) ? Math.round(distance) : null
    rows.push({
      vehicleId,
      minutes,
      // La misma regla que arrival-parser.ts y ArrivalsClient.java.
      arriving: minutes <= 0 || (distanceMeters !== null && distanceMeters <= 200 && minutes <= 1),
      distanceMeters,
      lat: Number.parseFloat(row.latitude),
      lon: Number.parseFloat(row.longitude),
    })
  }
  return rows.sort((left, right) => left.minutes - right.minutes)
}

function positions(body) {
  return (body?.data ?? []).map((item) => ({
    vehicleId: String(item.vehicleId ?? ''),
    lat: Number.parseFloat(item.latitude),
    lon: Number.parseFloat(item.longitude),
    bearing: Number.parseFloat(item.bearing),
    speed: Number.parseFloat(item.speed),
  })).filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lon))
}

/* ------------------------------------------------------------------ *
 * Casos                                                               *
 * ------------------------------------------------------------------ */

function caseList() {
  const cases = [
    // La que pidió Iván: Avda. de los Maristas, final del sentido 14|dos.
    { key: '14|dos', stopId: '196' },
    // Cerca de la cabecera: la ventana se corta antes de las seis paradas.
    { key: '14|uno', stopId: '197' },
  ]
  const busy = ['1', '2', '3', '4', '5', '7', '9', '11', '12', '13']
  for (const lineId of busy) {
    for (const slot of ['uno', 'dos']) {
      const direction = directions.get(`${lineId}|${slot}`)
      if (!direction) continue
      const index = Math.min(direction.stops.length - 2, slot === 'uno' ? 10 : 8)
      cases.push({ key: direction.key, stopId: direction.stops[index].stopId })
    }
  }
  // Un par de casos de cabecera más.
  for (const key of ['4|uno', '9|dos']) {
    const direction = directions.get(key)
    cases.push({ key, stopId: direction.stops[2].stopId })
  }
  return cases
}

async function collect() {
  const minutes = Number(arg('--minutes', '25'))
  const out = arg('--out', path.join(root, 'tracking-detector-samples.jsonl'))
  const until = Date.now() + minutes * 60_000
  const cases = caseList()
  let round = 0
  let samples = 0
  console.log(`Recogiendo ${minutes} min en ${out} (${cases.length} casos)`)

  while (Date.now() < until) {
    round += 1
    // Qué líneas tienen autobuses ahora: no se gasta un barrido en una que no circula.
    const all = await get('/api/siri/positions')
    const active = new Set(all.status === 'ok' ? (all.body?.data ?? []).map((item) => String(item.lineCode)) : [])
    for (const item of cases) {
      if (Date.now() >= until) break
      const direction = directions.get(item.key)
      if (all.status === 'ok' && !active.has(direction.lineId)) continue
      const target = direction.stops.findIndex((stop) => stop.stopId === item.stopId)
      const first = Math.max(0, target - BEFORE)
      const last = Math.min(direction.stops.length - 1, target + AFTER)
      const order = []
      for (let index = last; index >= first; index -= 1) order.push(index)

      const before = await get(`/api/siri/positions?line=${encodeURIComponent(direction.lineId)}`)
      const sweep = []
      let throttled = false
      for (const index of order) {
        const stopId = direction.stops[index].stopId
        const response = await get(`/api/siri/arrivals?stop=${encodeURIComponent(stopId)}`)
        if (response.status !== 'ok') {
          sweep.push({ index, stopId, status: response.status, at: response.at, rows: [] })
          if (response.status === 'throttled') {
            throttled = true
            break
          }
          continue
        }
        const rows = lineRows(response.body, direction.lineId, response.at)
        sweep.push({ index, stopId, status: rows.length > 0 ? 'ok' : 'empty', at: response.at, rows })
      }
      const after = await get(`/api/siri/positions?line=${encodeURIComponent(direction.lineId)}`)
      const sample = {
        round,
        key: item.key,
        lineId: direction.lineId,
        stopId: item.stopId,
        target,
        first,
        last,
        before: before.status === 'ok' ? { at: before.at, vehicles: positions(before.body) } : null,
        after: after.status === 'ok' ? { at: after.at, vehicles: positions(after.body) } : null,
        sweep,
      }
      fs.appendFileSync(out, JSON.stringify(sample) + '\n')
      samples += 1
      const head = sweep.find((stop) => stop.index === target)?.rows[0]
      console.log(`${new Date().toISOString().slice(11, 19)} #${samples} ${item.key} parada ${item.stopId} · bus ${head?.vehicleId ?? '—'} ${head ? head.minutes + ' min' : ''}`)
      if (throttled) {
        console.log('  429/muro: pausa de 30 s')
        await sleep(30_000)
      }
    }
  }
  console.log(`Fin: ${samples} barridos`)
}

/* ------------------------------------------------------------------ *
 * Análisis                                                            *
 * ------------------------------------------------------------------ */

const R = 6371000
function meters(a, b) {
  const toRad = Math.PI / 180
  const dLat = (b.lat - a.lat) * toRad
  const dLon = (b.lon - a.lon) * toRad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** Proyección de un punto sobre el segmento a-b, en metros (plano local). */
function project(point, a, b) {
  const kx = Math.cos(a.lat * Math.PI / 180) * 111320
  const ky = 110540
  const ax = 0, ay = 0
  const bx = (b.lon - a.lon) * kx, by = (b.lat - a.lat) * ky
  const px = (point.lon - a.lon) * kx, py = (point.lat - a.lat) * ky
  const length2 = bx * bx + by * by
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / length2))
  const dx = px - t * bx, dy = py - t * by
  return { t, offset: Math.sqrt(dx * dx + dy * dy), length: Math.sqrt(length2) }
}

/** Radio dentro del cual se considera que el autobús está EN la parada. */
const AT_STOP_RADIUS = 60

/**
 * Dónde está DE VERDAD el autobús según su GPS, en la ventana del caso.
 * { kind: 'at', index } · { kind: 'between', index } (entre index e index+1) ·
 * { kind: 'beyond' } (antes de la primera parada de la ventana) · null si no se puede decir.
 */
/** Rumbo de a hacia b, en grados desde el norte. */
function bearingOf(a, b) {
  const y = (b.lon - a.lon) * Math.cos(a.lat * Math.PI / 180)
  const x = b.lat - a.lat
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360
}

function bearingDelta(a, b) {
  const delta = Math.abs(a - b) % 360
  return delta > 180 ? 360 - delta : delta
}

/** Máxima diferencia de rumbo para dar por bueno que va en ESE sentido. */
const SAME_WAY_DEGREES = 80

function truthFor(direction, sample, vehicle) {
  if (!vehicle) return null
  const stops = direction.stops.map((stop) => network.stopsById[stop.stopId])
  // El rumbo del GPS evita confundir el autobús con el que pasa por la acera de
  // enfrente (o el mismo autobús en el otro sentido de su recorrido).
  const aligned = (from, to) => !Number.isFinite(vehicle.bearing) || (vehicle.speed ?? 1) <= 0.5
    || bearingDelta(vehicle.bearing, bearingOf(stops[from], stops[to])) <= SAME_WAY_DEGREES
  let best = null
  const from = Math.max(0, sample.first - 3)
  for (let index = from; index < Math.min(stops.length - 1, sample.last + 1); index += 1) {
    const p = project(vehicle, stops[index], stops[index + 1])
    if (p.offset > 150 || !aligned(index, index + 1)) continue
    if (!best || p.offset < best.offset) best = { index, ...p }
  }
  if (!best) return { kind: 'off' }
  // Misma definición que la app: "en la parada" es estar en ella (o pocos
  // metros pasada) o LLEGANDO a ella, a 200 m o menos; si no, entre dos.
  const along = best.t * best.length
  let place
  if (along <= TRUTH_PASSED_METERS) {
    place = { kind: 'at', index: best.index }
  } else if (best.length - along <= TRUTH_ARRIVING_METERS) {
    place = { kind: 'at', index: best.index + 1 }
  } else {
    place = { kind: 'between', index: best.index }
  }
  if (place.index < sample.first) return { kind: 'beyond' }
  if (place.index >= sample.last && !(place.kind === 'at' && place.index === sample.last)) return { kind: 'after' }
  if (place.kind === 'at' && place.index > sample.target) return { kind: 'after' }
  return place
}

/** Metros pasada una parada en los que el autobús todavía está "en" ella (GPS de un bus parado). */
const TRUTH_PASSED_METERS = 30
/** Metros antes de una parada a los que ya está llegando (el umbral de la fuente). */
const TRUTH_ARRIVING_METERS = 200

function sameTruth(a, b) {
  return a && b && a.kind === b.kind && a.index === b.index
}

function describe(place) {
  if (!place) return '—'
  return place.kind === 'at' || place.kind === 'between' ? `${place.kind}:${place.index}` : place.kind
}

/** Posiciones del eje vertical: at k → 2k, between k → 2k+1, beyond → 2·first−1. */
function slot(place, first) {
  if (!place) return null
  if (place.kind === 'at') return place.index * 2
  if (place.kind === 'between') return place.index * 2 + 1
  if (place.kind === 'beyond') return first * 2 - 1
  return null
}

async function analyze() {
  const file = process.argv[3]
  const reportFile = arg('--report', null)
  const sweepModule = await import(pathToFileURL(path.join(root, 'src/services/tracking-sweep.ts')).href)
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))

  // Las tres de la app y una variante para comparar la regla de "en la parada".
  const strategies = ['vehicle', 'time', 'auto', 'vehicle-100m', 'vehicle-sin-negativos', 'auto-sin-id']
  const strategyOptions = {
    vehicle: { strategy: 'vehicle' },
    time: { strategy: 'time' },
    auto: { strategy: 'auto' },
    // Variante: "en la parada" solo a 100 m o menos según la fuente.
    'vehicle-100m': { strategy: 'vehicle', atStop: (row) => row.distanceMeters !== null ? row.distanceMeters <= 100 : row.arriving },
    // Variante: sin la regla de la distancia negativa (lista = aún no ha pasado).
    'vehicle-sin-negativos': { strategy: 'vehicle', passedMeters: Number.POSITIVE_INFINITY },
    // Datos sin número de vehículo (se le quita a la fuente): la app cae a tiempos.
    'auto-sin-id': { strategy: 'auto' },
  }
  for (const sample of lines) {
    for (const stop of sample.sweep) {
      for (const row of stop.rows) {
        row.arriving = row.minutes <= 0 || row.arriving
      }
    }
  }
  const stats = new Map()
  const bump = (strategy, situation, field, amount = 1) => {
    const key = `${strategy}|${situation}`
    const entry = stats.get(key) ?? { strategy, situation, n: 0, exact: 0, near: 0, requests: 0, unknown: 0 }
    entry[field] += amount
    stats.set(key, entry)
  }

  const previousFollowed = new Map()
  let usable = 0
  let skipped = 0
  let ambiguous = 0
  const confusion = []

  for (const sample of lines) {
    const direction = directions.get(sample.key)
    const targetStop = sample.sweep.find((stop) => stop.index === sample.target)
    const head = targetStop?.rows[0] ?? null
    const followed = head?.vehicleId ?? null

    // Verdad: el GPS del autobús que la parada del aviso dice que viene primero.
    const findIn = (snapshot) => snapshot?.vehicles.find((item) => item.vehicleId === followed) ?? null
    const truthBefore = followed ? truthFor(direction, sample, findIn(sample.before)) : null
    const truthAfter = followed ? truthFor(direction, sample, findIn(sample.after)) : null
    const caseKey = `${sample.key}|${sample.stopId}`
    const previous = previousFollowed.get(caseKey)
    previousFollowed.set(caseKey, followed)

    // 'off': el GPS no está sobre el tramo mirado en ese sentido. Para el
    // detector eso es "más lejos" (viene de más atrás o aún va en el otro
    // sentido de su recorrido), pero no se puede verificar: se descarta.
    // GPS fuera del tramo de las 6 paradas en ese sentido: está "más lejos".
    for (const truth of [truthBefore, truthAfter]) {
      if (truth && truth.kind === 'off') truth.kind = 'beyond'
    }
    if (!followed || !truthBefore || !truthAfter || ['after'].includes(truthBefore.kind) || ['after'].includes(truthAfter.kind)) {
      skipped += 1
      continue
    }
    // GPS sobre el tramo pero el recorrido que le falta (lo dice la fuente) es
    // mucho más largo que el camino por la ventana: va por la acera de enfrente
    // y antes tiene que dar la vuelta. El GPS no basta para saberlo: se descarta.
    {
      const stops = direction.stops.map((stop) => network.stopsById[stop.stopId])
      const gps = findIn(sample.after)
      let path = meters(gps, stops[Math.max(sample.first, Math.min(sample.target, truthAfter.index ?? sample.first))])
      for (let index = Math.max(sample.first, truthAfter.index ?? sample.first); index < sample.target; index += 1) {
        path += meters(stops[index], stops[index + 1])
      }
      if (truthAfter.kind !== 'beyond' && head.distanceMeters !== null && head.distanceMeters > path * 2 + 800) {
        ambiguous += 1
        continue
      }
    }
    usable += 1

    // Situaciones (una muestra puede estar en varias).
    const situations = ['todas']
    const truth = truthAfter
    if (truth.kind === 'at') situations.push('bus en parada')
    if (truth.kind === 'between') situations.push('entre paradas')
    if (truth.kind === 'beyond') situations.push('más lejos de 6 paradas')
    if (!sameTruth(truthBefore, truthAfter)) situations.push('bus moviéndose durante el barrido')
    if (previous && previous !== followed) situations.push('el anterior acaba de pasar tu parada')
    const others = (sample.after?.vehicles ?? []).filter((item) => item.vehicleId !== followed)
      .map((item) => truthFor(direction, sample, item))
      .filter((item) => item && (item.kind === 'at' || item.kind === 'between'))
    if (others.length > 0) situations.push('dos buses de la línea en la ventana')
    if (sample.first === 0) situations.push('cabecera en la ventana')
    const stops = direction.stops.map((stop) => network.stopsById[stop.stopId])
    const near = truth.kind === 'at' || truth.kind === 'between'
      ? [truth.index - 1, truth.index, truth.index + 1].some((index) => index >= 0 && index + 1 < stops.length && meters(stops[index], stops[index + 1]) < 250)
      : false
    if (near) situations.push('paradas muy cercanas')

    for (const strategy of strategies) {
      // Se simula el barrido de la app: se van entregando las paradas en su orden
      // y se corta en cuanto la estrategia dice que ya tiene la respuesta.
      const results = new Map()
      let requests = 0
      let placement = null
      for (const stop of sample.sweep) {
        requests += 1
        results.set(stop.index, {
          status: stop.status,
          rows: strategy === 'auto-sin-id' ? stop.rows.map((row) => ({ ...row, vehicleId: null })) : stop.rows,
        })
        const located = sweepModule.locateBus({
          results,
          targetIndex: sample.target,
          first: sample.first,
          last: sample.last,
          skip: 0,
          ...strategyOptions[strategy],
        })
        placement = located.placement
        if (located.complete) break
      }
      const kind = placement?.kind ?? 'unknown'
      const guess = kind === 'unknown' ? null : { kind, index: placement.index }
      const ok = (t) => describe(guess) === describe(t)
      const exact = ok(truthAfter) || ok(truthBefore)
      const gs = slot(guess, sample.first)
      const nearHit = exact || (gs !== null && [truthBefore, truthAfter].some((t) => {
        const ts = slot(t, sample.first)
        return ts !== null && Math.abs(ts - gs) <= 1
      }))
      for (const situation of situations) {
        bump(strategy, situation, 'n')
        bump(strategy, situation, 'requests', requests)
        if (exact) bump(strategy, situation, 'exact')
        if (nearHit) bump(strategy, situation, 'near')
        if (!guess) bump(strategy, situation, 'unknown')
      }
      if (!exact && confusion.length < 400) {
        confusion.push(`${sample.key} p${sample.stopId} ${strategy}: dijo ${describe(guess)}, GPS ${describe(truthBefore)}→${describe(truthAfter)}`)
      }
    }
  }

  // Muestras sin número de vehículo: solo la estrategia por tiempo puede algo.
  const noVehicle = lines.filter((sample) => {
    const head = sample.sweep.find((stop) => stop.index === sample.target)?.rows[0]
    return head && !head.vehicleId
  }).length

  const situationsOrder = ['todas', 'bus en parada', 'entre paradas', 'más lejos de 6 paradas', 'bus moviéndose durante el barrido',
    'el anterior acaba de pasar tu parada', 'dos buses de la línea en la ventana', 'cabecera en la ventana', 'paradas muy cercanas']
  const pct = (a, b) => (b === 0 ? '—' : `${Math.round((a / b) * 100)} %`)
  const table = ['| Situación | n | Vehículo: exacto | Vehículo: ±½ tramo | Tiempo: exacto | Tiempo: ±½ tramo | Auto (la app): exacto | Auto sin vehicleId: exacto | Veh. «en parada» ≤100 m | Veh. sin regla de negativos | Peticiones (veh./tiempo) |',
    '|---|---|---|---|---|---|---|---|---|---|---|']
  for (const situation of situationsOrder) {
    const v = stats.get(`vehicle|${situation}`)
    const t = stats.get(`time|${situation}`)
    const a = stats.get(`auto|${situation}`)
    if (!v) continue
    const d = stats.get(`vehicle-100m|${situation}`)
    const g = stats.get(`vehicle-sin-negativos|${situation}`)
    const z = stats.get(`auto-sin-id|${situation}`)
    table.push(`| ${situation} | ${v.n} | ${pct(v.exact, v.n)} | ${pct(v.near, v.n)} | ${pct(t.exact, t.n)} | ${pct(t.near, t.n)} | ${pct(a.exact, a.n)} | ${pct(z.exact, z.n)} | ${pct(d.exact, d.n)} | ${pct(g.exact, g.n)} | ${(v.requests / v.n).toFixed(1)} / ${(t.requests / t.n).toFixed(1)} |`)
  }
  const summary = [
    `Barridos recogidos: ${lines.length} · utilizables (el GPS del autobús seguido sitúa al bus en la ventana o antes, en ese sentido): ${usable} · sin GPS utilizable en ese sentido: ${skipped} · GPS en la acera de enfrente (descartados): ${ambiguous}`,
    `Barridos cuya primera llegada no traía número de vehículo: ${noVehicle}`,
    `Periodo: ${new Date(lines[0]?.sweep[0]?.at ?? 0).toISOString()} → ${new Date(lines.at(-1)?.sweep.at(-1)?.at ?? 0).toISOString()}`,
    '',
    ...table,
  ].join('\n')
  console.log(summary)
  console.log('\nFallos (muestra):')
  console.log(confusion.slice(0, 60).join('\n'))
  if (reportFile) {
    fs.writeFileSync(reportFile, JSON.stringify({ summary, confusion, stats: Array.from(stats.values()) }, null, 2))
  }
}

const command = process.argv[2]
if (command === 'collect') {
  await collect()
} else if (command === 'analyze') {
  await analyze()
} else {
  console.log('Uso: collect --minutes 25 --out f.jsonl | analyze f.jsonl')
}
