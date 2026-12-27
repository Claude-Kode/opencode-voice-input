# opencode-voice-input

OpenCode 语音输入插件: 按快捷键录音, 调用语音识别服务转写为文字, 并直接插入当前输入框.

支持三种转写后端: DeepSeek ASR, 任意 OpenAI 兼容的 `/audio/transcriptions` 接口 (默认 SiliconFlow SenseVoice), 以及 Windows 自带的 SAPI 离线识别.

## 功能

- 全局快捷键 (默认 `alt+.`) 开始 / 停止录音, 结束后自动转写并插入.
- 状态栏实时显示 "准备录音 / 录音中 / 转写中".
- `/voice` 切换录音, `/voice-last` 重新插入上一次转写结果, `Esc` 取消进行中的录音或转写.
- 录音使用 Python 标准库 + Windows `winmm` (`waveIn*`), 不需要安装第三方依赖, 输出 16 kHz / 单声道 / 16 bit WAV.
- API Key 只从环境变量读取, 不写入配置文件.
- 临时录音文件在转写结束后自动删除.

## 环境要求

- Windows (录音依赖 `winmm`, 本地识别依赖 `System.Speech`)
- 支持 TUI 插件与 `context.renderer.keyInput.processPaste` 的 OpenCode 版本 (V2 TUI 插件 API)
- Python 3 (命令行中可直接调用 `python` 或 `python3`)
- PowerShell (仅 `sapi` 后端需要)

## 安装

把本仓库克隆或复制到 OpenCode 配置目录的 `plugins/voice-input` 下:

```powershell
git clone https://github.com/Claude-Kode/opencode-voice-input.git "$HOME\.config\opencode\plugins\voice-input"
```

然后在 `~/.config/opencode/cli.json` 的 `plugins` 数组中加入:

```json
{
  "package": "./plugins/voice-input",
  "options": {
    "provider": "deepseek",
    "apiKeyEnv": "SILICONFLOW_API_KEY",
    "deepseekKeyEnv": "DEEPSEEK_API_KEY",
    "endpoint": "https://api.siliconflow.cn/v1/audio/transcriptions",
    "model": "FunAudioLLM/SenseVoiceSmall",
    "hotkey": "alt+."
  }
}
```

设置对应后端的 API Key 环境变量, 重新打开终端后启动 OpenCode:

```powershell
$env:DEEPSEEK_API_KEY = "..."        # provider 为 deepseek 时使用
$env:SILICONFLOW_API_KEY = "..."     # provider 为 openai 并使用默认 SiliconFlow 接口时使用
```

## 配置项

全部写在 `options` 中, 均为可选:

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `provider` | `"openai"` | 转写后端: `"deepseek"`, `"openai"`, `"sapi"`. 其他值按 `"openai"` 处理 |
| `apiKeyEnv` | `"SILICONFLOW_API_KEY"` | `openai` 后端读取 API Key 的环境变量名 |
| `endpoint` | `https://api.siliconflow.cn/v1/audio/transcriptions` | `openai` 后端的转写接口地址 |
| `model` | `FunAudioLLM/SenseVoiceSmall` | `openai` 后端提交的模型名 |
| `deepseekEndpoint` | `https://api.deepseek.com/v1/tools/asr` | `deepseek` 后端的转写接口地址 |
| `deepseekKeyEnv` | `"DEEPSEEK_API_KEY"` | `deepseek` 后端读取 API Key 的环境变量名 |
| `hotkey` | `"alt+."` | 开始 / 停止录音的快捷键 |
| `language` | 未设置 | 传给 `openai` 后端的语言参数, 如 `"zh"` |
| `maxRecordSeconds` | `120` (`deepseek`) / `300` (其他) | 单次录音最长秒数, 超出自动停止; 实际范围 5 到后端上限 |

## 转写后端

| provider | 说明 | API Key 环境变量 | 单次上限 |
|---|---|---|---|
| `deepseek` | 调用 DeepSeek ASR 接口 | `DEEPSEEK_API_KEY` | 120 秒 |
| `openai` | 任意 OpenAI 兼容的 `/audio/transcriptions` 接口, 默认 SiliconFlow `FunAudioLLM/SenseVoiceSmall` | `SILICONFLOW_API_KEY` | 300 秒 |
| `sapi` | 调用 Windows `System.Speech` 本地识别 (zh-CN), 离线可用, 无需 Key, 准确率一般 | 无 | 受 30 秒识别超时限制 |

## 使用

| 操作 | 方式 |
|---|---|
| 开始 / 停止录音并转写 | 默认快捷键 `alt+.`, 或 `/voice` |
| 取消当前录音或转写 | `Esc` |
| 重新插入上一次转写结果 | `/voice-last` |

录音时底部状态栏会显示 `● 录音中 alt+. 停止`, 转写时显示 `… 转写中`, 转写完成后文字会插入当前输入框并弹出提示. 如果当前不在输入界面, 转写结果仍会保留, 可用 `/voice-last` 重新插入.

## 工作原理

1. `tui.tsx` 监听快捷键, 在系统临时目录下创建本次录音的临时文件夹, 启动 `record.py`.
2. `record.py` 通过 `winmm` 的 `waveIn*` 接口录制 16 kHz / 单声道 / 16 bit WAV, 输出 `READY` 后开始录音, 检测到停止标记文件或达到时长上限后结束.
3. `stt.ts` 按 `provider` 调用对应后端: 通过 HTTPS 上传 WAV (读取 `DEEPSEEK_API_KEY` 或 `SILICONFLOW_API_KEY`), 或者启动 `recognize_sapi.ps1` 调用本地 `System.Speech`.
4. `tui.tsx` 清理临时文件, 并通过 OpenCode 的 `keyInput.processPaste` 把转写文本写入输入框.

## 文件说明

| 文件 | 说明 |
|---|---|
| `tui.tsx` | 插件入口: 快捷键与斜杠命令注册, 录音状态管理, 状态栏显示, 文本插入 |
| `stt.ts` | 转写实现: DeepSeek ASR, OpenAI 兼容接口, 本地 SAPI |
| `record.py` | Windows 录音脚本, 仅使用 Python 标准库 |
| `recognize_sapi.ps1` | 使用 PowerShell `System.Speech` 做 zh-CN 离线识别 |

## 已知限制

- 仅支持 Windows.
- 依赖 OpenCode TUI 插件 API 中的 `context.renderer.keyInput.processPaste`, 该接口属于内部接口, OpenCode 升级后可能变化.
- 转写文本通过粘贴方式插入, 末尾会自动补一个空格.
- `sapi` 后端为系统自带听写引擎, 识别质量明显弱于云端后端.

## License

MIT
