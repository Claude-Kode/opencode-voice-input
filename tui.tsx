import { Plugin } from "@opencode/plugin/tui"
import { createSignal, Show } from "solid-js"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { recognizeSapi, transcribeDeepSeek, transcribeWav } from "./stt"

type Options = {
  provider?: "sapi" | "openai" | "deepseek"
  apiKeyEnv?: string
  endpoint?: string
  model?: string
  deepseekEndpoint?: string
  deepseekKeyEnv?: string
  hotkey?: string
  language?: string
  maxRecordSeconds?: number
}

type Phase = "idle" | "starting" | "recording" | "transcribing"

type ActiveRecording = {
  child: ChildProcess
  exited: Promise<number | null>
  tempDir: string
  wavPath: string
  stopPath: string
  getError: () => string
}

const DEFAULT_ENDPOINT = "https://api.siliconflow.cn/v1/audio/transcriptions"
const DEFAULT_DEEPSEEK_ENDPOINT = "https://api.deepseek.com/v1/tools/asr"
const DEFAULT_MODEL = "FunAudioLLM/SenseVoiceSmall"
const DEFAULT_HOTKEY = "alt+."
const SCRIPT_PATH = fileURLToPath(new URL("./record.py", import.meta.url))
const MIN_AUDIO_BYTES = 3200 * 0.2

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function shortPreview(text: string, max = 24): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max)}...`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function launchRecorder(exe: string, args: string[]) {
  const child = spawn(exe, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
    child.once("error", () => resolve(null))
  })

  let stdout = ""
  let stderr = ""
  let spawnError: Error | undefined
  child.once("error", (error) => {
    spawnError = error
  })
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })

  const ready = new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => {
      finish(new Error("录音脚本启动超时"))
    }, 15_000)
    const poll = setInterval(() => {
      if (stdout.includes("READY")) {
        clearInterval(poll)
        finish()
      }
    }, 30)
    child.once("error", (error) => {
      clearInterval(poll)
      finish(error)
    })
    child.once("exit", (code) => {
      clearInterval(poll)
      if (stdout.includes("READY")) {
        finish()
        return
      }
      const detail = stderr.replace(/^ERROR:\s*/m, "").trim()
      finish(new Error(detail || `录音进程启动失败 (退出码 ${code ?? "null"})`))
    })
  })

  return {
    child,
    exited,
    ready,
    getError: () => spawnError?.message || stderr.replace(/^ERROR:\s*/m, "").trim(),
  }
}

async function spawnRecorder(wavPath: string, stopPath: string, maxSeconds: number) {
  const args = ["-u", SCRIPT_PATH, wavPath, stopPath, String(maxSeconds)]

  let lastError: unknown
  for (const exe of ["python", "python3"]) {
    const launched = launchRecorder(exe, args)
    try {
      await launched.ready
      return launched
    } catch (error) {
      lastError = error
      launched.child.kill()
      await launched.exited.catch(() => undefined)
      if (!(error instanceof Error) || !/ENOENT/i.test(error.message)) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error("找不到可用的 Python (python/python3)")
}

export default Plugin.define({
  id: "voice.input",
  setup(context) {
    const options = (context.options ?? {}) as Options
    const provider = options.provider === "sapi" || options.provider === "deepseek" ? options.provider : "openai"
    const apiKeyEnv =
      provider === "deepseek" ? options.deepseekKeyEnv || "DEEPSEEK_API_KEY" : options.apiKeyEnv || "SILICONFLOW_API_KEY"
    const endpoint = options.endpoint || DEFAULT_ENDPOINT
    const deepseekEndpoint = options.deepseekEndpoint || DEFAULT_DEEPSEEK_ENDPOINT
    const model = options.model || DEFAULT_MODEL
    const hotkey = options.hotkey || DEFAULT_HOTKEY
    const limitSeconds = provider === "deepseek" ? 120 : 300
    const maxRecordSeconds = Math.max(5, Math.min(limitSeconds, Number(options.maxRecordSeconds ?? limitSeconds)))

    const [phase, setPhase] = createSignal<Phase>("idle")
    let active: ActiveRecording | undefined
    let abortController: AbortController | undefined
    let lastText = ""
    let disposed = false

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info", duration = 3000) => {
      context.ui.toast.show({ title: "语音输入", message, variant, duration })
    }

    async function cleanupRecording(record: ActiveRecording | undefined) {
      if (!record) return
      await rm(record.tempDir, { recursive: true, force: true }).catch(() => undefined)
    }

    async function startRecording() {
      if (disposed) return
      setPhase("starting")
      const tempDir = path.join(os.tmpdir(), `opencode-voice-${randomUUID()}`)
      const wavPath = path.join(tempDir, "recording.wav")
      const stopPath = path.join(tempDir, "stop")
      let launched: Awaited<ReturnType<typeof spawnRecorder>> | undefined
      try {
        await mkdir(tempDir, { recursive: true })
        launched = await spawnRecorder(wavPath, stopPath, maxRecordSeconds)
        active = { ...launched, tempDir, wavPath, stopPath, getError: launched.getError }
        if (disposed) {
          await cancelActive()
          return
        }
        setPhase("recording")
        toast(`开始录音, 再按 ${hotkey} 停止并转写`, "info", 2000)
      } catch (error) {
        if (launched) launched.child.kill()
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
        active = undefined
        setPhase("idle")
        toast(errorMessage(error), "error", 6000)
      }
    }

    async function finishRecording(record: ActiveRecording): Promise<{ wav: Uint8Array; wavPath: string }> {
      await writeFile(record.stopPath, "1").catch(() => undefined)
      const result = await Promise.race([record.exited, sleep(6000).then(() => "timeout" as const)])
      if (result === "timeout") {
        record.child.kill()
        await record.exited.catch(() => undefined)
        await cleanupRecording(record)
        throw new Error("录音进程停止超时")
      }
      if (result !== 0) {
        const detail = record.getError()
        await cleanupRecording(record)
        throw new Error(detail || `录音进程异常退出 (退出码 ${result ?? "null"})`)
      }
      const wav = await readFile(record.wavPath)
      if (wav.length < 44 + MIN_AUDIO_BYTES) {
        await cleanupRecording(record)
        throw new Error("录音太短, 请说完后再按一次停止")
      }
      return {
        wav: new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength),
        wavPath: record.wavPath,
      }
    }

    function insertText(text: string) {
      const route = context.ui.router.current()
      if (route.type !== "home" && route.type !== "session") {
        toast(`当前不在输入界面, 可用 /voice-last 重新插入: ${shortPreview(text)}`, "warning", 6000)
        return
      }
      const keyInput = (context.renderer as unknown as {
        keyInput?: { processPaste?: (data: Uint8Array, metadata?: unknown) => void }
      }).keyInput
      if (!keyInput?.processPaste) {
        throw new Error("当前 OpenCode 版本不支持插入文本")
      }
      keyInput.processPaste(new TextEncoder().encode(text + " "), undefined)
    }

    async function stopAndTranscribe() {
      const record = active
      active = undefined
      setPhase("transcribing")
      let wav: Uint8Array
      let wavPath: string
      try {
        const finished = await finishRecording(record!)
        wav = finished.wav
        wavPath = finished.wavPath
      } catch (error) {
        if (!disposed) {
          setPhase("idle")
          toast(errorMessage(error), "error", 5000)
        }
        return
      }
      if (disposed) {
        await cleanupRecording(record)
        return
      }

      const apiKey = provider === "sapi" ? undefined : process.env[apiKeyEnv]?.trim()
      if (provider !== "sapi" && !apiKey) {
        await cleanupRecording(record)
        setPhase("idle")
        toast(`未找到环境变量 ${apiKeyEnv}, 请设置后重新打开终端`, "error", 7000)
        return
      }

      const controller = new AbortController()
      abortController = controller
      try {
        const text =
          provider === "sapi"
            ? await recognizeSapi(wavPath, controller.signal)
            : provider === "deepseek"
              ? await transcribeDeepSeek(
                  wav,
                  { endpoint: deepseekEndpoint, apiKey: apiKey! },
                  controller.signal,
                )
              : await transcribeWav(
                  wav,
                  { endpoint, model, apiKey: apiKey!, language: options.language },
                  controller.signal,
                )
        if (controller.signal.aborted || disposed) return
        if (!text) {
          toast("未识别到内容, 请靠近麦克风重试", "warning", 4000)
          return
        }
        lastText = text
        insertText(text)
        toast(`已插入: ${shortPreview(text)}`, "success", 3000)
      } catch (error) {
        if (controller.signal.aborted || disposed) return
        toast(errorMessage(error), "error", 7000)
      } finally {
        await cleanupRecording(record)
        if (abortController === controller) abortController = undefined
        if (!disposed) setPhase("idle")
      }
    }

    async function cancelActive() {
      abortController?.abort()
      abortController = undefined
      const record = active
      active = undefined
      if (record) {
        await writeFile(record.stopPath, "1").catch(() => undefined)
        const result = await Promise.race([record.exited, sleep(3000).then(() => "timeout" as const)])
        if (result === "timeout") {
          record.child.kill()
          await record.exited.catch(() => undefined)
        }
        await cleanupRecording(record)
      }
      if (!disposed) setPhase("idle")
    }

    async function toggle() {
      const current = phase()
      if (current === "starting") return
      if (current === "idle") {
        await startRecording()
        return
      }
      if (current === "recording") {
        await stopAndTranscribe()
        return
      }
      if (current === "transcribing") {
        await cancelActive()
        toast("已取消转写", "info", 2000)
      }
    }

    async function cancel() {
      if (phase() === "idle") {
        toast("当前没有进行中的录音或转写", "info", 2000)
        return
      }
      await cancelActive()
      toast("已取消", "info", 2000)
    }

    function reinsertLast() {
      if (!lastText) {
        toast("还没有可重新插入的转写结果", "warning", 2500)
        return
      }
      try {
        insertText(lastText)
        toast(`已重新插入: ${shortPreview(lastText)}`, "success", 2500)
      } catch (error) {
        toast(errorMessage(error), "error", 5000)
      }
    }

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => (
        <Show when={phase() !== "idle"}>
          <text
            fg={
              phase() === "recording"
                ? context.theme.text.feedback.error.base
                : phase() === "transcribing"
                  ? context.theme.text.feedback.warning.base
                  : context.theme.text.muted
            }
          >
            {phase() === "recording"
              ? `● 录音中 ${hotkey} 停止`
              : phase() === "transcribing"
                ? "… 转写中"
                : "… 准备录音"}
          </text>
        </Show>
      ),
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "voice.toggle",
          title: "语音输入: 开始/停止录音",
          group: "Voice",
          bind: hotkey,
          palette: true,
          slash: { name: "voice" },
          run: () => toggle(),
        },
        {
          id: "voice.last",
          title: "语音输入: 重新插入上次转写",
          group: "Voice",
          palette: true,
          slash: { name: "voice-last" },
          run: () => reinsertLast(),
        },
        {
          id: "voice.cancel",
          title: "语音输入: 取消录音或转写",
          group: "Voice",
          bind: "escape",
          enabled: () => phase() !== "idle",
          run: (_input, event) => {
            if (phase() === "transcribing") {
              void cancel()
              return
            }
            if (phase() === "recording") {
              void cancel()
              return
            }
            return false
          },
        },
      ],
    }))

    return () => {
      disposed = true
      abortController?.abort()
      const record = active
      active = undefined
      if (record) {
        void writeFile(record.stopPath, "1")
          .catch(() => undefined)
          .then(() => record.exited)
          .then(() => cleanupRecording(record))
          .catch(() => undefined)
      }
    }
  },
})
