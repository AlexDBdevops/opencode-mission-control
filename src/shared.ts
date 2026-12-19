// Estado compartido entre la parte de servidor (que escribe) y la TUI (que lee).
// Se usa disco y no RPC: ambas partes corren en esta máquina y así el registro
// sobrevive a reinicios y se puede abrir a mano.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, parse, resolve } from "node:path"

export const DATA_DIR = join(homedir(), ".local", "share", "opencode", "mission-control")
export const EVENTS_FILE = join(DATA_DIR, "events.jsonl")
export const HEALTH_FILE = join(DATA_DIR, "health.json")
/** Configuración local (cadenas, privacidad): vive fuera del repo y no se publica. */
export const CONFIG_FILE = join(homedir(), ".config", "opencode", "mission-control.json")

const MAX_LOG_BYTES = 1024 * 1024
const KEEP_LOG_LINES = 2000

export type ModelKey = string // "proveedor/modelo"

export type FailureKind = "quota" | "rate" | "overloaded" | "auth" | "context" | "provider" | "other"

export interface HealthEntry {
  downUntil: number
  kind: FailureKind
  reason: string
  failures: number
  lastFailure: number
}

export type Health = Record<ModelKey, HealthEntry>

export interface LogEvent {
  at: number
  // "blocked": sesión frenada por el tope de sesiones en marcha.
  type: "failure" | "fallback" | "fallback-skipped" | "recovered" | "manual" | "blocked"
  sessionID?: string
  model?: ModelKey
  to?: ModelKey
  kind?: FailureKind
  message?: string
}

export interface Config {
  /** Cadenas por agente (`default` para el resto). Sin cadena no hay cambio automático. */
  chains: Record<string, ModelKey[]>
  /** Única salida permitida para las sesiones privadas. Vacía: las privadas nunca cambian solas. */
  privateChain: ModelKey[]
  /** Agentes cuyas sesiones (y sus subagentes) son privadas. */
  privateAgents: string[]
  /** Expresión regular (multilínea, sin mayúsculas) que marca un proyecto como privado. */
  privacyMarker: string
  /** Ficheros donde se busca el marcador, desde la carpeta de la sesión hacia arriba. */
  privacyFiles: string[]
  autoSwitch: boolean
  resume: boolean
  maxRunning: number
  maxAutoPerWindow: number
  windowMinutes: number
}

export const DEFAULT_CONFIG: Config = {
  chains: {},
  privateChain: [],
  privateAgents: [],
  privacyMarker: "^\\s*Privacy:\\s*private\\b",
  privacyFiles: ["AGENTS.md"],
  autoSwitch: true,
  resume: true,
  maxRunning: 0,
  maxAutoPerWindow: 3,
  windowMinutes: 30,
}

/** Valores por defecto, luego el fichero local y por último las opciones del plugin. */
export function loadConfig(options: Partial<Config> = {}): Config {
  let file: Partial<Config> = {}
  try {
    file = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))
  } catch {
    // sin fichero (o ilegible): solo valores por defecto y opciones
  }
  const merged = { ...DEFAULT_CONFIG, ...file, ...options }
  merged.chains = { ...(file.chains ?? {}), ...(options.chains ?? {}) }
  return merged
}

export const keyOf = (model: { providerID: string; id: string } | undefined): ModelKey | undefined =>
  model ? `${model.providerID}/${model.id}` : undefined

export const splitKey = (key: ModelKey) => {
  const slash = key.indexOf("/")
  return { providerID: key.slice(0, slash), id: key.slice(slash + 1) }
}

/** Quita de un texto lo que parezca una credencial antes de guardarlo o enseñarlo. */
export function redact(text: string): string {
  return text
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza***")
    .replace(/\b(gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}/g, "$1_***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, "$1$2***")
    .replace(/\b[A-Za-z0-9+/_-]{40,}\b/g, "***")
}

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
}

let tightened = false
/** El estado puede llevar mensajes de error de proveedores: solo lo lee el usuario. */
export function tightenPermissions() {
  if (tightened) return
  tightened = true
  try {
    ensureDir()
    chmodSync(DATA_DIR, 0o700)
    for (const file of [EVENTS_FILE, HEALTH_FILE, join(DATA_DIR, "locks")]) {
      if (existsSync(file)) chmodSync(file, file.endsWith("locks") ? 0o700 : 0o600)
    }
  } catch {}
}

function rotateLog() {
  try {
    if (statSync(EVENTS_FILE).size <= MAX_LOG_BYTES) return
    const lines = readFileSync(EVENTS_FILE, "utf8").trim().split("\n").slice(-KEEP_LOG_LINES)
    const tmp = `${EVENTS_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 })
    renameSync(tmp, EVENTS_FILE)
  } catch {}
}

export function appendEvent(event: LogEvent) {
  try {
    ensureDir()
    const clean = event.message ? { ...event, message: redact(event.message) } : event
    appendFileSync(EVENTS_FILE, JSON.stringify(clean) + "\n", { mode: 0o600 })
    rotateLog()
  } catch {}
}

/** Lee solo el final del registro: la TUI lo consulta cada pocos segundos. */
export function readEvents(limit = 50): LogEvent[] {
  try {
    const size = statSync(EVENTS_FILE).size
    const tail = 64 * 1024
    let text = readFileSync(EVENTS_FILE, "utf8")
    if (size > tail) text = text.slice(-tail).replace(/^[^\n]*\n/, "")
    return text
      .trim()
      .split("\n")
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line) as LogEvent
        } catch {
          return undefined
        }
      })
      .filter((item): item is LogEvent => !!item)
      .reverse()
  } catch {
    return []
  }
}

export function readHealth(): Health {
  try {
    return JSON.parse(readFileSync(HEALTH_FILE, "utf8")) as Health
  } catch {
    return {}
  }
}

export function writeHealth(health: Health) {
  try {
    ensureDir()
    // Temporal por proceso: dos instancias de OpenCode no se pisan el mismo fichero a medias.
    const tmp = `${HEALTH_FILE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(health, null, 2), { mode: 0o600 })
    renameSync(tmp, HEALTH_FILE)
  } catch {}
}

/** Busca el marcador de privacidad desde la carpeta de la sesión hacia arriba (repo o $HOME). */
export function isPrivateDirectory(directory: string | undefined, config: Config): boolean {
  if (!directory) return false
  let marker: RegExp
  try {
    marker = new RegExp(config.privacyMarker, "im")
  } catch {
    return false
  }
  const home = homedir()
  let dir = resolve(directory)
  const root = parse(dir).root
  for (let depth = 0; depth < 32; depth++) {
    for (const name of config.privacyFiles) {
      try {
        if (marker.test(readFileSync(join(dir, name), "utf8"))) return true
      } catch {
        // el archivo no existe: se mira el siguiente
      }
    }
    if (dir === home || dir === root || existsSync(join(dir, ".git"))) break
    dir = dirname(dir)
  }
  return false
}

/** Modelos que comparten cuota: si uno la agota, caen todos (Zen y OpenRouter gratis son por cuenta). */
export function quotaGroup(key: ModelKey): string | undefined {
  if (key.startsWith("opencode/") && key.endsWith("-free")) return "zen-free"
  if (key.startsWith("openrouter/") && key.endsWith(":free")) return "openrouter-free"
  if (key.startsWith("claude-agent/")) return "claude-pro"
  return undefined
}

export function isDown(health: Health, key: ModelKey, now = Date.now()): boolean {
  if ((health[key]?.downUntil ?? 0) > now) return true
  const group = quotaGroup(key)
  if (!group) return false
  return Object.entries(health).some(([other, entry]) => entry.kind === "quota" && entry.downUntil > now && quotaGroup(other) === group)
}

/** Clasifica el error del proveedor con lo que se ha visto de verdad en opencode.log. */
export function classify(error: { type?: string; message?: string; status?: number }): FailureKind {
  const text = `${error.type ?? ""} ${error.message ?? ""}`.toLowerCase()
  const status = error.status
  if (/context|too long|maximum context|token limit exceeded|prompt is too long/.test(text)) return "context"
  if (
    status === 402 ||
    /free usage limit|usage limit|5-hour limit|hour limit|usage credits|quota|resource_exhausted|insufficient|billing|credit/.test(
      text,
    )
  )
    return "quota"
  // Un modelo que no existe o no está conectado no se arregla esperando unos minutos.
  if (status === 401 || status === 403 || /unauthori[sz]ed|invalid api key|authentication|forbidden|model (is )?unavailable|model not found|unknown model|no such model/.test(text))
    return "auth"
  if (status === 503 || status === 529 || /overloaded|high demand|unavailable|capacity/.test(text)) return "overloaded"
  if (status === 429 || /rate.?limit|too many requests/.test(text)) return "rate"
  if ((status !== undefined && status >= 500) || /provider|upstream|gateway|timeout|econn|socket/.test(text))
    return "provider"
  return "other"
}

/** Hora de "Resets at ..." que mandan algunos proveedores, en milisegundos UTC. */
export function parseResetAt(message: string): number | undefined {
  const m = message.match(
    /resets at (\d{1,2})\/(\d{1,2})\/(\d{4}),? (\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(WET|GMT|UTC)?([+-]\d{1,2}(?::?\d{2})?)?/i,
  )
  if (!m) return undefined
  const [, a, b, y, hh, mi, s, ampm, , offset] = m
  // Con AM/PM la fecha viene mes/día (formato de EE. UU.); sin él, día/mes.
  const [month, day] = ampm ? [+a, +b] : [+b, +a]
  let hour = +hh % (ampm ? 12 : 24)
  if (ampm?.toUpperCase() === "PM") hour += 12
  let offsetMin = 0
  if (offset) {
    const [, sign, oh, om] = offset.match(/([+-])(\d{1,2}):?(\d{2})?/) ?? []
    offsetMin = (sign === "-" ? -1 : 1) * (+oh * 60 + +(om ?? 0))
  }
  return Date.UTC(+y, month - 1, day, hour, +mi, +(s ?? 0)) - offsetMin * 60_000
}

/** Cuánto se aparca un modelo según el tipo de fallo. */
export function cooldownMs(kind: FailureKind, key: ModelKey, message = "", now = Date.now()): number {
  // Si el proveedor dice cuánto esperar ("Please retry in 4h38m16s", típico con
  // "N requests per day"), se respeta: si no, se vuelve a golpear el mismo límite.
  const retryIn = message.match(/retry in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i)
  if (retryIn && (retryIn[1] || retryIn[2] || retryIn[3])) {
    const ms = ((+(retryIn[1] ?? 0) * 60 + +(retryIn[2] ?? 0)) * 60 + +(retryIn[3] ?? 0)) * 1000
    if (ms > 0) return ms + 60_000
  }
  if (kind === "rate" && /per day|daily/i.test(message)) {
    const next = new Date(now)
    next.setUTCHours(24, 0, 0, 0)
    return next.getTime() - now
  }
  switch (kind) {
    case "quota": {
      const at = parseResetAt(message)
      if (at && at > now) return at - now + 60_000
      // Cuotas gratis de Zen y OpenRouter: por cuenta y día (se reinician a las 00:00 UTC).
      if (key.startsWith("opencode/") || key.endsWith(":free")) {
        const next = new Date(now)
        next.setUTCHours(24, 0, 0, 0)
        return next.getTime() - now
      }
      // Resto de cuotas: se vuelve a probar en 1 h.
      return 60 * 60_000
    }
    case "auth":
      return 6 * 60 * 60_000
    case "overloaded":
      return 5 * 60_000
    case "rate":
      return 15 * 60_000
    case "provider":
      return 10 * 60_000
    default:
      return 0
  }
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${String(m % 60).padStart(2, "0")} min`
}
