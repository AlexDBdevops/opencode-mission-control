// Estado compartido entre la parte de servidor (que escribe) y la TUI (que lee).
// Se usa disco y no RPC: ambas partes corren en esta máquina y así el registro
// sobrevive a reinicios y se puede abrir a mano.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const DATA_DIR = join(homedir(), ".local", "share", "opencode", "mission-control")
export const EVENTS_FILE = join(DATA_DIR, "events.jsonl")
export const HEALTH_FILE = join(DATA_DIR, "health.json")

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

export const keyOf = (model: { providerID: string; id: string } | undefined): ModelKey | undefined =>
  model ? `${model.providerID}/${model.id}` : undefined

export const splitKey = (key: ModelKey) => {
  const slash = key.indexOf("/")
  return { providerID: key.slice(0, slash), id: key.slice(slash + 1) }
}

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
}

export function appendEvent(event: LogEvent) {
  try {
    ensureDir()
    appendFileSync(EVENTS_FILE, JSON.stringify(event) + "\n")
  } catch {}
}

export function readEvents(limit = 50): LogEvent[] {
  try {
    const lines = readFileSync(EVENTS_FILE, "utf8").trim().split("\n")
    return lines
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
    const tmp = HEALTH_FILE + ".tmp"
    writeFileSync(tmp, JSON.stringify(health, null, 2))
    renameSync(tmp, HEALTH_FILE)
  } catch {}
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
  if (status === 401 || status === 403 || /unauthori[sz]ed|invalid api key|authentication|forbidden/.test(text))
    return "auth"
  if (status === 503 || status === 529 || /overloaded|high demand|unavailable|capacity/.test(text)) return "overloaded"
  if (status === 429 || /rate.?limit|too many requests/.test(text)) return "rate"
  if ((status !== undefined && status >= 500) || /provider|upstream|gateway|timeout|econn|socket/.test(text))
    return "provider"
  return "other"
}

/** Cuánto se aparca un modelo según el tipo de fallo. */
export function cooldownMs(kind: FailureKind, key: ModelKey, message = "", now = Date.now()): number {
  // 2026-12-09: si el proveedor dice cuánto esperar ("Please retry in 4h38m16s", típico de
  // Gemini con "N requests per day"), se respeta: antes se aparcaba solo 5 min y se volvía a
  // golpear el mismo límite decenas de veces.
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
      // Claude Pro trae la hora exacta: "Resets at 8/12/2026, 12:30:00 WET" (día/mes/año).
      const reset = message.match(/resets at (\d{1,2})\/(\d{1,2})\/(\d{4}), (\d{1,2}):(\d{2})(?::(\d{2}))? (WET|GMT|UTC)/i)
      if (reset) {
        const [, d, mo, y, h, mi, s] = reset
        const at = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? 0))
        if (at > now) return at - now + 60_000
      }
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
