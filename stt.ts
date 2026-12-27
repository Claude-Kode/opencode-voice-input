import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

export type SttConfig = {
  endpoint: string
  model: string
  apiKey: string
  language?: string
}

export type DeepSeekConfig = {
  endpoint: string
  apiKey: string
}

const SAPI_SCRIPT_PATH = fileURLToPath(new URL("./recognize_sapi.ps1", import.meta.url))

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function stripTags(text: string): string {
  return text.replace(/<\|[^|>]*\|>/g, "").trim()
}

export async function transcribeDeepSeek(
  wav: Uint8Array,
  config: DeepSeekConfig,
  signal?: AbortSignal,
): Promise<string> {
  const form = new FormData()
  form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav")

  let response: Response
  try {
    response = await fetch(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: form,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`无法连接 DeepSeek 语音识别服务: ${errorMessage(error)}`)
  }

  const body = await response.text()
  if (!response.ok) {
    const hint =
      response.status === 401
        ? "DeepSeek API Key 无效或已失效"
        : response.status === 413
          ? "录音文件过大, 请缩短录音时间"
          : response.status === 429
            ? "请求过于频繁, 请稍后重试"
            : response.status === 503 || response.status === 504
              ? "DeepSeek 语音识别服务繁忙, 请稍后重试"
              : "DeepSeek 语音识别请求失败"
    throw new Error(`${hint} (HTTP ${response.status}): ${extractError(body)}`)
  }

  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    data = body
  }
  let text = ""
  if (typeof data === "string") {
    text = data
  } else if (data && typeof data === "object") {
    const record = data as Record<string, unknown>
    if (typeof record.text === "string") text = record.text
  }
  return stripTags(text)
}

export function recognizeSapi(wavPath: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        SAPI_SCRIPT_PATH,
        "-WavPath",
        wavPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      clearTimeout(timer)
      fn()
    }
    const onAbort = () => {
      child.kill()
      finish(() => reject(new DOMException("转写已取消", "AbortError")))
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error("本地语音识别超时")))
    }, 30_000)

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.once("error", (error) => {
      finish(() => reject(new Error(`无法启动本地语音识别: ${errorMessage(error)}`)))
    })
    child.once("close", (code) => {
      finish(() => {
        if (code !== 0) {
          const detail = stderr.replace(/^ERROR:\s*/m, "").trim()
          reject(new Error(detail || `本地语音识别失败 (退出码 ${code ?? "null"})`))
          return
        }
        resolve(stdout.trim())
      })
    })
  })
}

function extractError(body: string): string {
  try {
    const data = JSON.parse(body) as Record<string, unknown>
    const message = data.message ?? (data.error as Record<string, unknown> | undefined)?.message ?? data.detail
    if (typeof message === "string" && message.trim()) return message.trim()
  } catch {
    // 非 JSON 响应, 直接截断原文
  }
  return body.trim().slice(0, 300) || "未知错误"
}

export async function transcribeWav(wav: Uint8Array, config: SttConfig, signal?: AbortSignal): Promise<string> {
  const form = new FormData()
  form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav")
  form.append("model", config.model)
  if (config.language) form.append("language", config.language)

  let response: Response
  try {
    response = await fetch(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: form,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`无法连接转写服务: ${errorMessage(error)}`)
  }

  const body = await response.text()
  if (!response.ok) {
    const hint =
      response.status === 401
        ? "API Key 无效或已失效"
        : response.status === 429
          ? "请求过于频繁或额度不足"
          : response.status === 503 || response.status === 504
            ? "转写服务繁忙, 请稍后重试"
            : "转写请求失败"
    throw new Error(`${hint} (HTTP ${response.status}): ${extractError(body)}`)
  }

  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    data = body
  }

  let text = ""
  if (typeof data === "string") {
    text = data
  } else if (data && typeof data === "object") {
    const record = data as Record<string, unknown>
    if (typeof record.text === "string") {
      text = record.text
    } else if (typeof record.result === "string") {
      text = record.result
    }
  }

  return stripTags(text)
}
