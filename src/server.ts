// Control de fallos de modelos.
//
// CAMBIO 2026-12-11: vuelve el flujo normal de las sesiones. El 2026-12-09 se apagó el cambio
// automático y se puso un tope de 1 sesión, y el resultado era que cualquier 429 dejaba la
// sesión parada y había que cambiar de modelo a mano. Ahora, por defecto:
//   - Auto-cambio ACTIVADO: al fallar un modelo se pasa al siguiente sano de la cadena y la
//     sesión continúa sola (resume). Hasta 3 cambios por sesión cada 30 min, para no dar
//     vueltas en bucle si todos los modelos están caídos.
//   - Sin tope de sesiones en marcha (varias pestañas pueden trabajar a la vez).
//   - Cuota agotada y credenciales inválidas no se reintentan: se aparca el modelo y se cambia.
//     Un límite de ritmo corto (p. ej. "retry in 35s") sí deja reintentar a OpenCode.
// Para volver al modo conservador: opciones del plugin autoSwitch:false, resume:false y
// maxRunning con el número de sesiones permitidas.
//
// Descripción original:
// 1. Hook `retry`: cada fallo del proveedor se registra y el modelo queda aparcado un
//    tiempo según el tipo (cuota, saturación, auth...). Si reintentar no tiene sentido
//    (cuota agotada, auth), se corta el reintento para no perder minutos.
// 2. Evento `session.execution.failed`: se cambia la sesión al primer modelo sano de su
//    cadena y se le pide que continúe. Con tope por sesión para no entrar en bucle.
//
// Privacidad: el agente `private` y los proyectos con "Privacy: private" en su
// HANDOFF.md solo pueden caer a modelos locales (ollama).
import { Plugin } from "@opencode/plugin"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  DATA_DIR,
  type FailureKind,
  type Health,
  type ModelKey,
  appendEvent,
  classify,
  cooldownMs,
  fmtDuration,
  isDown,
  keyOf,
  readHealth,
  splitKey,
  writeHealth,
} from "./shared"

/** Cadenas por defecto, de más a menos preferido. Se pueden sobrescribir con options.chains. */
const DEFAULT_CHAINS: Record<string, ModelKey[]> = {
  // Decisión 2026-12-14: los modelos locales (ollama) salen de la cadena automática.
  // Quedan listados abajo solo como referencia; `private` usa PRIVATE_CHAIN, no esta cadena.
  // Ojo: la cuota gratis de Zen y la de OpenRouter son POR CUENTA (no por modelo), así que
  // si cae una, `quotaGroup` aparca todas las de su grupo y se salta a la siguiente cadena.
  default: [
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/google/gemma-4-31b-it:free",
    "openrouter/nvidia/nemotron-3.5-lightning:free",
    "claude-agent/haiku",
    "google/gemini-flash-latest",
    // Listados, no activos: "ollama/local-model", "ollama/local-code-model", "ollama/local-model-large"
  ],
  // Claude se agota por ventanas de 5 h: cae a lo mejor de Gemini y luego a la cadena normal.
  claude: [
    "claude-agent/sonnet",
    "google/gemini-flash-latest",
    "claude-agent/haiku",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/google/gemma-4-31b-it:free",
  ],
}

/** Única salida permitida para lo privado: modelos locales. */
const PRIVATE_CHAIN: ModelKey[] = [
  // 2026-12-18: renombrados. DeepSeek R1 queda instalado pero fuera de la cadena.
  "ollama/local-model",
  "ollama/local-code-model",
]

/** Tipos de fallo que justifican cambiar de modelo. */
const SWITCHABLE: FailureKind[] = ["quota", "rate", "overloaded", "auth", "provider"]

const RESUME_TEXT = (from: string, to: string, why: string) =>
  `[cambio automático de modelo] ${from} ha fallado (${why}). Ahora eres ${to}. ` +
  `Continúa exactamente donde se quedó la tarea anterior, sin repetir lo ya hecho.`

interface Shared {
  health: Health
  seen: Set<string>
  lastFailure: Map<string, { model: ModelKey; kind: FailureKind; message: string; at: number }>
  autos: Map<string, number[]>
}

// Un solo estado por proceso aunque el plugin se cargue en varias ubicaciones.
const shared: Shared = ((globalThis as any).__missionControl ??= {
  health: readHealth(),
  seen: new Set<string>(),
  lastFailure: new Map(),
  autos: new Map(),
})

const LOCK_DIR = join(DATA_DIR, "locks")

/** Exclusión entre instancias (y procesos): solo una gestiona cada evento. */
function claim(id: string): boolean {
  try {
    if (!existsSync(LOCK_DIR)) mkdirSync(LOCK_DIR, { recursive: true })
    writeFileSync(join(LOCK_DIR, id.replace(/[^\w.-]/g, "_")), "", { flag: "wx" })
    return true
  } catch {
    return false
  }
}

function cleanLocks() {
  try {
    const old = Date.now() - 24 * 60 * 60_000
    for (const name of readdirSync(LOCK_DIR)) {
      const file = join(LOCK_DIR, name)
      if (statSync(file).mtimeMs < old) rmSync(file, { force: true })
    }
  } catch {}
}

function markDown(model: ModelKey, kind: FailureKind, message: string) {
  const ms = cooldownMs(kind, model, message)
  if (ms <= 0) return
  // Releer por si otra instancia o la consola (rehabilitar) lo cambió.
  shared.health = { ...readHealth() }
  const prev = shared.health[model]
  const now = Date.now()
  shared.health[model] = {
    downUntil: Math.max(prev?.downUntil ?? 0, now + ms),
    kind,
    reason: message.split("\n")[0].slice(0, 200),
    failures: (prev?.failures ?? 0) + 1,
    lastFailure: now,
  }
  writeHealth(shared.health)
}

/** Un proyecto es privado si HANDOFF.md o AGENTS.md declaran "Privacy: private". */
function isPrivateProject(directory: string | undefined): boolean {
  if (!directory) return false
  for (const name of ["HANDOFF.md", "AGENTS.md"]) {
    try {
      const text = readFileSync(join(directory, name), "utf8")
      if (/^\s*Privacy:\s*private/im.test(text)) return true
    } catch {
      // el archivo no existe: se mira el siguiente
    }
  }
  return false
}

export default Plugin.define({
  id: "mission-control",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as {
      chains?: Record<string, ModelKey[]>
      maxAutoPerWindow?: number
      windowMinutes?: number
      resume?: boolean
      autoSwitch?: boolean
      maxRunning?: number
    }
    const chains = { ...DEFAULT_CHAINS, ...(options.chains ?? {}) }
    const maxAuto = options.maxAutoPerWindow ?? 3
    const windowMs = (options.windowMinutes ?? 30) * 60_000
    // 2026-12-11: el flujo normal es cambiar de modelo y continuar solo (ver cabecera).
    const autoSwitch = options.autoSwitch !== false
    const resume = options.resume !== false
    // Sin tope de sesiones en marcha: varias pestañas pueden trabajar a la vez.
    const maxRunning = options.maxRunning ?? 0
    cleanLocks()

    // --- 1. Registrar cada fallo y decidir si merece la pena reintentar ---
    const retry = await ctx.session.hook("retry", (event) => {
      const model = keyOf(event.model)!
      const kind = classify(event.error)
      const now = Date.now()
      shared.lastFailure.set(event.sessionID, { model, kind, message: event.error.message, at: now })

      const dedupe = `${event.sessionID}:${model}:${event.attempt}:${Math.floor(now / 5000)}`
      if (!shared.seen.has(dedupe)) {
        if (shared.seen.size > 5000) shared.seen.clear()
        shared.seen.add(dedupe)
        appendEvent({
          at: now,
          type: "failure",
          sessionID: event.sessionID,
          model,
          kind,
          message: `intento ${event.attempt}: ${event.error.message.split("\n")[0].slice(0, 300)}`,
        })
      }

      // Cuota agotada o credenciales inválidas: reintentar solo gasta peticiones y no arregla
      // nada, así que se corta ya y se cambia de modelo. Un límite de ritmo corto ("retry in
      // 35s") sí deja reintentar a OpenCode: cambiar de modelo por esperar medio minuto es peor.
      if (kind === "quota" || kind === "auth") {
        event.decision = { retry: false }
        markDown(model, kind, event.error.message)
        return
      }
      if (kind === "rate" && cooldownMs(kind, model, event.error.message) > 2 * 60_000) {
        event.decision = { retry: false }
        markDown(model, kind, event.error.message)
        return
      }
      if (kind === "provider" && event.attempt >= 2) {
        event.decision = { retry: false }
        markDown(model, kind, event.error.message)
      }
    })

    // --- 2. Cuando la ejecución falla del todo, cambiar de modelo y seguir ---
    const handleFailure = async (eventID: string, sessionID: string, error: { type: string; message: string; status?: number }) => {
      if (!claim(eventID)) return
      const now = Date.now()
      const recent = shared.lastFailure.get(sessionID)
      const kind = recent && now - recent.at < 10 * 60_000 ? recent.kind : classify(error)

      let session: any
      try {
        session = await ctx.session.get({ sessionID })
      } catch {
        return
      }
      const failed: ModelKey | undefined =
        recent && now - recent.at < 10 * 60_000 ? recent.model : keyOf(session?.model)
      if (!failed) return

      if (!SWITCHABLE.includes(kind)) {
        appendEvent({ at: now, type: "fallback-skipped", sessionID, model: failed, kind, message: "fallo no achacable al proveedor: no se cambia de modelo" })
        return
      }
      markDown(failed, kind, error.message)

      // Por defecto, parar y avisar: el usuario decide si cambia de modelo.
      if (!autoSwitch) {
        const until = readHealth()[failed]?.downUntil ?? now
        appendEvent({
          at: now,
          type: "fallback-skipped",
          sessionID,
          model: failed,
          kind,
          message: `${failed} en límite (${kind}), aparcado ${fmtDuration(until - now)}. Sesión parada, sin reintentos ni cambio de modelo. Para seguir: /control y Ctrl+O.`,
        })
        return
      }

      // Tope anti-bucle por sesión.
      const history = (shared.autos.get(sessionID) ?? []).filter((at) => now - at < windowMs)
      if (history.length >= maxAuto) {
        appendEvent({ at: now, type: "fallback-skipped", sessionID, model: failed, kind, message: `tope de ${maxAuto} cambios automáticos en ${fmtDuration(windowMs)}` })
        return
      }

      const agent: string = session?.agent ?? "build"
      const directory: string | undefined = session?.location?.directory ?? ctx.location?.directory
      const privateOnly = agent === "private" || isPrivateProject(directory)
      const chain = privateOnly ? PRIVATE_CHAIN : (chains[agent] ?? chains.default)

      shared.health = readHealth()
      const next = chain.find((candidate) => candidate !== failed && !isDown(shared.health, candidate, now))
      if (!next) {
        appendEvent({ at: now, type: "fallback-skipped", sessionID, model: failed, kind, message: privateOnly ? "proyecto privado: no hay otro modelo local sano" : "todos los modelos de la cadena están caídos" })
        return
      }

      try {
        await ctx.session.switchModel({ sessionID, model: splitKey(next) as any })
      } catch (cause) {
        appendEvent({ at: now, type: "fallback-skipped", sessionID, model: failed, to: next, kind, message: `no se pudo cambiar de modelo: ${String(cause).slice(0, 200)}` })
        return
      }
      history.push(now)
      shared.autos.set(sessionID, history)
      appendEvent({ at: now, type: "fallback", sessionID, model: failed, to: next, kind, message: error.message.split("\n")[0].slice(0, 200) })

      if (resume) {
        try {
          // Un respiro para que el cambio de modelo se asiente antes de pedir que continúe.
          await new Promise((resolve) => setTimeout(resolve, 500))
          await ctx.session.prompt({ sessionID, text: RESUME_TEXT(failed, next, kind) } as any)
        } catch (cause) {
          appendEvent({ at: Date.now(), type: "fallback-skipped", sessionID, model: next, message: `cambiado pero no se pudo reanudar: ${String(cause).slice(0, 200)}` })
        }
      }
    }

    // --- 3. Tope opcional de sesiones principales en marcha (por defecto 0 = sin tope) ---
    const running: Map<string, number> = ((globalThis as any).__missionControlRunning ??= new Map())
    const parentOf = (session: any): string | undefined =>
      session?.parentID ?? session?.parentId ?? session?.parent_id ?? session?.parent?.id ?? undefined

    const handleStarted = async (eventID: string, sessionID: string) => {
      if (maxRunning <= 0) return
      const now = Date.now()
      // Limpieza por si se perdió algún evento de fin: pasados 30 min la sesión deja de contar
      // (peor caso: se permite una sesión de más, nunca se bloquea todo para siempre).
      for (const [id, at] of running) if (now - at > 30 * 60_000) running.delete(id)
      if (running.has(sessionID)) return
      // Se apunta ANTES de esperar a ctx.session.get: si la ejecución falla rápido (un 429 tarda
      // menos de 1 s), el evento de fin llega durante la espera y la borra. Antes se apuntaba
      // después y quedaba una sesión fantasma "en marcha" que bloqueaba todas las demás.
      const othersRunning = running.size
      running.set(sessionID, now)
      let session: any
      try {
        session = await ctx.session.get({ sessionID })
      } catch {}
      // Subagentes: cuelgan de una sesión que ya está en marcha, no cuentan.
      if (parentOf(session)) {
        running.delete(sessionID)
        return
      }
      if (!running.has(sessionID)) return // ya terminó mientras se consultaba
      if (othersRunning >= maxRunning && claim(`start-${eventID}`)) {
        running.delete(sessionID)
        try {
          await (ctx.session as any).interrupt({ sessionID })
          appendEvent({
            at: now,
            type: "blocked",
            sessionID,
            message: `Ya hay ${running.size} sesión en marcha (tope ${maxRunning}). Esta se ha parado: lánzala cuando acabe la otra.`,
          })
          return
        } catch (cause) {
          appendEvent({ at: now, type: "blocked", sessionID, message: `no se pudo parar la sesión extra: ${String(cause).slice(0, 200)}` })
        }
      }
    }

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.execution.failed",
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.interrupted",
          ],
          signal: controller.signal,
        })) {
          const data = (event as any).data
          if (!data?.sessionID) continue
          const type = String((event as any).type ?? (event as any).name ?? "")
          if (type === "session.execution.started") {
            void handleStarted(String((event as any).id), data.sessionID).catch(() => {})
            continue
          }
          running.delete(data.sessionID)
          // Si el evento no trae tipo, se reconoce el fallo por llevar error (comportamiento anterior).
          if (type ? type !== "session.execution.failed" : !data.error) continue
          void handleFailure(String((event as any).id), data.sessionID, data.error ?? { type: "unknown", message: "" }).catch(
            () => {},
          )
        }
      } catch {}
    })()

    return async () => {
      controller.abort()
      await retry.dispose()
    }
  },
})
