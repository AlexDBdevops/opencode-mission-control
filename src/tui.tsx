// Consola de control: una vista por encima de todo (/control o <leader>p) con todas las
// sesiones, la salud de los modelos y el registro de fallos y cambios automáticos.
// Además, una línea de resumen al pie del prompt y de la portada.
import { Plugin } from "@opencode/plugin/tui"
import { createSignal, Show } from "solid-js"
import {
  type Health,
  type LogEvent,
  appendEvent,
  fmtDuration,
  isPrivateDirectory,
  loadConfig,
  readEvents,
  readHealth,
  splitKey,
  writeHealth,
} from "./shared"

const REFRESH_MS = 2000
const IDLE_WINDOW_MS = 3 * 60 * 60_000
const TOAST_SCAN_MS = 500

// Los avisos de OpenCode no exponen dismiss() al plugin: se localiza la caja del
// aviso en el renderer y se pulsa su manejador de ratón, que avanza la cola.
const collectToasts = (node: any, found: any[] = []): any[] => {
  if (!node || node._isDestroyed) return found
  if (node.zIndex === 2600 && node.top === 1 && node.right === 2) {
    found.push(node)
  }
  const children = typeof node.getChildren === "function" ? node.getChildren() : []
  for (const child of children) collectToasts(child, found)
  return found
}

const toastText = (node: any): string => {
  if (!node || node._isDestroyed) return ""
  const own = typeof node.plainText === "string" ? node.plainText : ""
  const children = typeof node.getChildren === "function" ? node.getChildren() : []
  return [own, ...children.map(toastText)].join(" ")
}

const short = (text: string | undefined, max = 48) => {
  const value = text ?? "(sin título)"
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

const ago = (at: number | undefined) => (at ? `hace ${fmtDuration(Date.now() - at)}` : "")

const clock = (at: number) => new Date(at).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })

const modelName = (model: { providerID: string; id: string } | undefined) => (model ? `${model.providerID}/${model.id}` : "—")

const KIND_LABEL: Record<string, string> = {
  quota: "cuota agotada",
  rate: "límite de ritmo",
  overloaded: "saturado",
  auth: "credenciales",
  context: "contexto lleno",
  provider: "error del proveedor",
  other: "otro",
}

export default Plugin.define({
  id: "mission-control",
  setup(context) {
    const config = loadConfig(((context as any).options ?? {}) as any)
    const [health, setHealth] = createSignal<Health>(readHealth())
    const [events, setEvents] = createSignal<LogEvent[]>(readEvents(30))
    const [hasToasts, setHasToasts] = createSignal(false)

    const refresh = () => {
      setHealth(readHealth())
      setEvents(readEvents(30))
    }
    const timer = setInterval(refresh, REFRESH_MS)

    const scanToasts = () => {
      const count = collectToasts((context.renderer as any)?.root).length
      setHasToasts(count > 0)
      return count
    }
    const clearAllToasts = async () => {
      for (let i = 0; i < 60; i++) {
        const toast = collectToasts((context.renderer as any)?.root)[0]
        if (!toast) break
        // Un aviso con acción ("› Open") abriría una sesión al pulsarlo; mejor dejarlo caducar.
        if (toastText(toast).includes("›")) break
        const event = {
          type: "up",
          button: 0,
          x: 0,
          y: 0,
          modifiers: { shift: false, alt: false, ctrl: false },
          target: toast,
          currentTarget: toast,
          propagationStopped: true,
          defaultPrevented: false,
          stopPropagation() {},
          preventDefault() {},
        }
        if (typeof toast.processMouseEvent === "function") toast.processMouseEvent(event)
        else toast._mouseListeners?.up?.call(toast, event)
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      scanToasts()
      ;(context.renderer as any)?.requestRender?.()
    }
    const toastScanTimer = setInterval(scanToasts, TOAST_SCAN_MS)

    const sessions = () => context.data.session.list() as any[]
    const statusOf = (id: string) => String(context.data.session.status(id) ?? "idle")

    const downModels = () => {
      const now = Date.now()
      return Object.entries(health())
        .filter(([, entry]) => entry.downUntil > now)
        .sort((a, b) => a[1].downUntil - b[1].downUntil)
    }

    const goTo = (sessionID: string) => {
      if (context.ui.tabs.enabled()) context.ui.tabs.focus(sessionID)
      else context.ui.router.navigate({ type: "session", sessionID })
    }

    const revive = (key: string) => {
      const current = readHealth()
      delete current[key]
      writeHealth(current)
      appendEvent({ at: Date.now(), type: "manual", model: key, message: "rehabilitado a mano desde la consola" })
      refresh()
      context.ui.toast.show({ message: `${key} vuelve a estar disponible`, variant: "success" })
    }

    // Misma regla que el servidor: agente privado, proyecto con el marcador o antecesora privada.
    const isPrivateSession = (sessionID: string): boolean => {
      const all = sessions()
      let current = all.find((item) => item.id === sessionID)
      for (let depth = 0; current && depth < 16; depth++) {
        if (config.privateAgents.includes(current.agent)) return true
        const directory = current.location?.directory ?? current.directory
        if (directory && isPrivateDirectory(directory, config)) return true
        const parent = current.parentID ?? current.parentId
        if (!parent) return !directory
        current = all.find((item) => item.id === parent)
        if (!current) return true
      }
      return false
    }

    const switchModel = async (sessionID: string) => {
      const all = (context.data.location.model.list(context.location ?? context.data.location.default()) ?? []) as any[]
      // En una sesión privada solo se ofrecen los modelos de la cadena privada: con un Enter
      // equivocado el contexto privado no debe poder salir a un proveedor externo.
      const privateOnly = isPrivateSession(sessionID)
      const models = privateOnly ? all.filter((model) => config.privateChain.includes(`${model.providerID}/${model.id}`)) : all
      if (privateOnly && models.length === 0) {
        context.ui.toast.show({ message: "Sesión privada: no hay modelos privados configurados para cambiar", variant: "error" })
        return
      }
      const now = Date.now()
      const picked = await context.ui.dialog.select({
        title: privateOnly ? "Cambiar el modelo de la sesión (privada: solo modelos privados)" : "Cambiar el modelo de la sesión",
        options: models.map((model) => {
          const key = `${model.providerID}/${model.id}`
          const entry = health()[key]
          const down = entry && entry.downUntil > now
          return {
            title: key,
            value: key,
            description: down ? `caído (${KIND_LABEL[entry.kind]}) ${fmtDuration(entry.downUntil - now)} más` : model.name,
            category: down ? "Caídos" : key.endsWith(":free") || key.includes("-free") ? "Gratis" : config.privateChain.includes(key) ? "Privados" : "Disponibles",
          }
        }),
      })
      if (!picked) return
      try {
        await (context.client as any).session.switchModel({ sessionID, model: splitKey(picked) })
        appendEvent({ at: Date.now(), type: "manual", sessionID, to: picked, message: "modelo cambiado a mano desde la consola" })
        context.ui.toast.show({ message: `Sesión pasada a ${picked}`, variant: "success" })
      } catch (cause) {
        context.ui.toast.show({ message: `No se pudo cambiar: ${String(cause).slice(0, 120)}`, variant: "error" })
      }
    }

    // --- La consola ---
    const openConsole = async (): Promise<void> => {
      refresh()
      const now = Date.now()
      const all = sessions()
      const running = all.filter((item) => statusOf(item.id) === "running")
      const failed = all.filter(
        (item) => statusOf(item.id) !== "running" && item.outcome === "failed" && now - (item.time?.updated ?? 0) < IDLE_WINDOW_MS,
      )
      const idle = all
        .filter(
          (item) =>
            statusOf(item.id) !== "running" && item.outcome !== "failed" && now - (item.time?.updated ?? 0) < IDLE_WINDOW_MS,
        )
        .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
        .slice(0, 12)

      const sessionOption = (item: any, category: string) => {
        const cost = context.data.session.cost(item.id)
        return {
          title: short(item.title),
          value: `s:${item.id}`,
          description: [item.agent ?? "", modelName(item.model), typeof cost === "number" ? `${cost.toFixed(3)} $` : "", ago(item.time?.updated)]
            .filter(Boolean)
            .join(" · "),
          category,
        }
      }

      const options = [
        ...running.map((item) => sessionOption(item, `▶ Trabajando (${running.length})`)),
        ...failed.map((item) => sessionOption(item, `✖ Terminaron con error (${failed.length})`)),
        ...downModels().map(([key, entry]) => ({
          title: key,
          value: `m:${key}`,
          description: `${KIND_LABEL[entry.kind] ?? entry.kind} · vuelve en ${fmtDuration(entry.downUntil - now)} · ${entry.failures} fallos · Enter = rehabilitar`,
          category: "⚠ Modelos aparcados",
        })),
        ...events()
          .slice(0, 15)
          .map((event, index) => ({
            title: `${clock(event.at)} ${event.type === "fallback" ? `${event.model} → ${event.to}` : `${event.type} ${event.model ?? event.to ?? ""}`}`,
            value: `e:${index}`,
            description: `${event.kind ? KIND_LABEL[event.kind] + " · " : ""}${short(event.message, 90)}`,
            category: "☰ Registro (fallos y cambios automáticos)",
          })),
        ...idle.map((item) => sessionOption(item, `· En reposo, últimas 3 h (${idle.length})`)),
      ]

      if (options.length === 0) {
        await context.ui.dialog.alert({ title: "Consola de control", message: "No hay sesiones recientes ni incidencias. Todo tranquilo." })
        return
      }

      const reopen = () => {
        context.ui.dialog.clear()
        setTimeout(() => void openConsole(), 0)
      }

      const value = await context.ui.dialog.select({
        title: `Consola de control · ${running.length} trabajando · ${failed.length} con error · ${downModels().length} modelos aparcados`,
        options,
        actions: [
          {
            bind: "ctrl+o",
            title: "Cambiar modelo",
            onTrigger: (selected: string) => {
              if (!selected?.startsWith("s:")) return
              context.ui.dialog.clear()
              void switchModel(selected.slice(2))
            },
          },
          { bind: "ctrl+r", title: "Refrescar", side: "right", selection: "none", onTrigger: reopen },
          { bind: "ctrl+x", title: "Limpiar avisos", side: "right", selection: "none", onTrigger: () => void clearAllToasts() },
        ],
      })
      if (!value) return
      const [type, rest] = [value.slice(0, 1), value.slice(2)]
      if (type === "s") return goTo(rest)
      if (type === "m") {
        const ok = await context.ui.dialog.confirm({
          title: "Rehabilitar modelo",
          message: `¿Quitar ${rest} de la lista de aparcados? El fallback podrá volver a elegirlo.`,
          label: { confirm: "Rehabilitar", cancel: "Cancelar" },
        })
        if (ok) revive(rest)
        return
      }
      if (type === "e") {
        const event = events()[Number(rest)]
        if (event?.sessionID) goTo(event.sessionID)
      }
    }

    // --- Resumen de una línea ---
    const Summary = () => {
      const text = () => {
        refreshTick()
        const down = downModels()
        const parts: string[] = []
        // Una sola línea corta. Cuántas sesiones trabajan ya lo dice work-indicator, y cada cambio
        // de modelo sale en su aviso; aquí solo cuántos modelos hay aparcados (los nombres, en /control).
        if (down.length > 0) parts.push(`${down.length} ${down.length === 1 ? "modelo aparcado" : "modelos aparcados"}`)
        return parts.length ? `◆ ${parts.join(" · ")}` : ""
      }
      return (
        <Show when={text() || hasToasts()}>
          <box flexDirection="row" gap={1}>
            <Show when={text()}>
              <text fg={context.theme.text.base}>{text()}</text>
            </Show>
            <Show when={hasToasts()}>
              <box
                onMouseUp={(event) => {
                  event.stopPropagation()
                  void clearAllToasts()
                }}
              >
                <text fg={context.theme.text.base}>✕ borrar avisos</text>
              </box>
            </Show>
          </box>
        </Show>
      )
    }
    const [refreshTick, setRefreshTick] = createSignal(0)
    const summaryTimer = setInterval(() => setRefreshTick((n) => (n + 1) % 1_000_000), REFRESH_MS)

    // Aviso cuando el servidor hace un cambio automático.
    let lastSeen = events()[0]?.at ?? 0
    const notifyTimer = setInterval(() => {
      const fresh = events().filter(
        (event) => event.at > lastSeen && (event.type === "fallback" || event.type === "fallback-skipped" || event.type === "blocked"),
      )
      if (fresh.length === 0) return
      lastSeen = Math.max(...fresh.map((event) => event.at))
      for (const event of fresh.reverse()) {
        context.ui.toast.show({
          title:
            event.type === "fallback"
              ? "Cambio automático de modelo"
              : event.type === "blocked"
                ? "Tope de sesiones en marcha"
                : "Modelo en límite: sesión parada",
          message: event.type === "fallback" ? `${event.model} → ${event.to} (${KIND_LABEL[event.kind ?? "other"]})` : (event.message ?? ""),
          variant: event.type === "fallback" ? "info" : "error",
          duration: 6000,
        })
      }
    }, REFRESH_MS)

    const disposers = [
      context.ui.slot({ append: "prompt.footer.status", render: () => <Summary /> }),
      context.ui.slot({ append: "home.footer.status", render: () => <Summary /> }),
    ]

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "mission-control.open",
          title: "Consola de control: sesiones, modelos y fallos",
          description: "Vista general de todo lo que está en marcha",
          group: "Control",
          bind: "<leader>p",
          palette: true,
          slash: { name: "control", aliases: ["consola"] },
          enabled: () => true,
          run: () => void openConsole(),
        },
      ],
      bindings: ["mission-control.open"],
    }))

    return () => {
      clearInterval(timer)
      clearInterval(summaryTimer)
      clearInterval(notifyTimer)
      clearInterval(toastScanTimer)
      for (const dispose of disposers) dispose()
    }
  },
})
