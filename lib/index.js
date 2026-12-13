// dsh-omni-workstation — application-level Vision-Language-Model analyzer.
// Host half: registers the `analyze_image` tool on the global tools registry
// (shared by every session of this deployment) and serves the settings web
// routes used by the client-half settings page. Config is stored at
// $DSH_HOME/omni-vision.json (beside the settings document when available).
//
// v1.3: multi-card API list (`apis`), multi-protocol requests
// (openai-completions / openai-responses / anthropic-messages / google-gemini),
// Ollama provider support, single-request failover (each call restarts from the
// top card), and dynamic tool registration (analyze_image hidden when no valid
// card is configured).
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import {
  VIDEO_BUILDER_CMD,
  CUSTOM_ADAPTER_PROTOCOL,
  VIDEO_CARD_HARD_MAX,
  clampVideoCardLimit,
  loadCustomAdapter,
  validateCustomAdapter,
  runCustomAdapterVideo,
  buildVideoBuilderGuide
} from './video-builder.js'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHmac } from 'node:crypto'
import jpegJs from './vendor/jpeg-js/index.cjs'
import { encodePng } from './vendor/png.js'
import { isAbsoluteLocalPath } from './path-util.js'
import { SCHEMA_FILE_NAME, configDirOf, resolveActiveConfig } from './config-path.js'
import { buildVisionToolDefs } from './vision-tools.js'

const name = 'dsh-omni-workstation'
// v2.14: `webServer` is no longer a hard dependency. CLI/headless compositions
// (@deepseek-ai/dsh-headless) mount no HTTP server but do provide `tools`/`llm`,
// so requiring it made the whole plugin — every tool — silently unavailable
// there. The /omni/* routes bind only when the service is present.
const inject = ['tools', 'llm']

const Config = z.object({})

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_MEDIA_BYTES = 64 * 1024 * 1024
const MAX_STT_BYTES = 64 * 1024 * 1024
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const GITHUB_REPO_URL = 'https://github.com/huashenglian/dsh-omni-workstation'
const GITHUB_API_REPO = 'https://api.github.com/repos/huashenglian/dsh-omni-workstation'

// ---------- v2.17: version-regression guard ----------
// `~/.dsh/profiles/<p>/package.json` pins this plugin to an exact registry
// version, so any pnpm pass can silently reinstall that older build over a
// locally installed newer one (a 0.2.x beta reverted to 0.1.2 in the field).
// The plugin cannot stop pnpm, but it can refuse to be quiet about it: the last
// version it ran as is remembered in the config, and a lower one is reported in
// the log plus the settings "about" card.
const versionTriple = (v) => String(v || '').split('-')[0].split('.').map((n) => Math.floor(Number(n) || 0)).slice(0, 3)
function compareSemverLoose(a, b) {
  const x = versionTriple(a)
  const y = versionTriple(b)
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1
  }
  return 0
}
let versionGuard = { current: pkgVersion, lastKnown: '', downgraded: false }
let versionGuardChecked = false

// ---------- config model: list of API cards ----------
const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-gemini']

// v1.5 provider presets. fixedUrl: true = built-in fixed provider (URL and
// protocol are baked in and NOT user-editable via the UI; uses the apiKey
// stored in the config file). false = user-configurable URL. Entries with
// keyRequired must carry an apiKey in the config file to be valid.
// Excluded from the built-in list on purpose: github-copilot (OAuth-only),
// amazon-bedrock / azure-openai-responses / google-vertex (credential model is
// not key+URL), cloudflare-* / opencode* (no provider-level base URL), mistral
// (proprietary conversations protocol), deepseek (no multimodal models).
const PROVIDERS = {
  custom:            { protocol: 'openai-completions', endpoint: '', keyRequired: true, fixedUrl: false },
  ollama:            { protocol: 'openai-completions', endpoint: '', keyRequired: false, fixedUrl: false },
  comfyui:           { protocol: 'comfyui-image', endpoint: '', keyRequired: false, fixedUrl: false },
  // ---- built-in fixed providers (pi-ai catalog; multi-protocol entries use their primary protocol) ----
  agnes:             { protocol: 'openai-completions', endpoint: 'https://apihub.agnes-ai.com/v1', keyRequired: true, fixedUrl: true },
  'agnes-cn':          { protocol: 'openai-completions', endpoint: 'https://api.agnes-ai.cn/v1', keyRequired: true, fixedUrl: true },
  anthropic:         { protocol: 'anthropic-messages', endpoint: 'https://api.anthropic.com', keyRequired: true, fixedUrl: true },
  'ant-ling':          { protocol: 'openai-completions', endpoint: 'https://api.ant-ling.com/v1', keyRequired: true, fixedUrl: true },
  cerebras:          { protocol: 'openai-completions', endpoint: 'https://api.cerebras.ai/v1', keyRequired: true, fixedUrl: true },
  fireworks:         { protocol: 'openai-completions', endpoint: 'https://api.fireworks.ai/inference', keyRequired: true, fixedUrl: true },
  google:            { protocol: 'google-gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta', keyRequired: true, fixedUrl: true },
  groq:              { protocol: 'openai-completions', endpoint: 'https://api.groq.com/openai/v1', keyRequired: true, fixedUrl: true },
  huggingface:       { protocol: 'openai-completions', endpoint: 'https://router.huggingface.co/v1', keyRequired: true, fixedUrl: true },
  'kimi-coding':       { protocol: 'anthropic-messages', endpoint: 'https://api.kimi.com/coding', keyRequired: true, fixedUrl: true },
  minimax:           { protocol: 'anthropic-messages', endpoint: 'https://api.minimax.io/anthropic', keyRequired: true, fixedUrl: true },
  'minimax-cn':        { protocol: 'anthropic-messages', endpoint: 'https://api.minimaxi.com/anthropic', keyRequired: true, fixedUrl: true },
  moonshotai:        { protocol: 'openai-completions', endpoint: 'https://api.moonshot.ai/v1', keyRequired: true, fixedUrl: true },
  'moonshotai-cn':     { protocol: 'openai-completions', endpoint: 'https://api.moonshot.cn/v1', keyRequired: true, fixedUrl: true },
  nvidia:            { protocol: 'openai-completions', endpoint: 'https://integrate.api.nvidia.com/v1', keyRequired: true, fixedUrl: true },
  openai:            { protocol: 'openai-responses', endpoint: 'https://api.openai.com/v1', keyRequired: true, fixedUrl: true },
  openrouter:        { protocol: 'openai-completions', endpoint: 'https://openrouter.ai/api/v1', keyRequired: true, fixedUrl: true },
  // 通义千问（Qwen）平台即百炼（DashScope），API Key = DASHSCOPE_API_KEY。
  // 走 DashScope OpenAI 兼容通道（compatible-mode/v1），非 token-plan.*.maas 网关。
  'qwen-token-plan':   { protocol: 'openai-completions', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyRequired: true, fixedUrl: true },
  'qwen-token-plan-cn':{ protocol: 'openai-completions', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyRequired: true, fixedUrl: true },
  together:          { protocol: 'openai-completions', endpoint: 'https://api.together.ai/v1', keyRequired: true, fixedUrl: true },
  'vercel-ai-gateway': { protocol: 'anthropic-messages', endpoint: 'https://ai-gateway.vercel.sh', keyRequired: true, fixedUrl: true },
  xai:               { protocol: 'openai-completions', endpoint: 'https://api.x.ai/v1', keyRequired: true, fixedUrl: true },
  xiaomi:            { protocol: 'openai-completions', endpoint: 'https://api.xiaomimimo.com/v1', keyRequired: true, fixedUrl: true },
  'xiaomi-token-plan-ams': { protocol: 'openai-completions', endpoint: 'https://token-plan-ams.xiaomimimo.com/v1', keyRequired: true, fixedUrl: true },
  'xiaomi-token-plan-cn':  { protocol: 'openai-completions', endpoint: 'https://token-plan-cn.xiaomimimo.com/v1', keyRequired: true, fixedUrl: true },
  'xiaomi-token-plan-sgp': { protocol: 'openai-completions', endpoint: 'https://token-plan-sgp.xiaomimimo.com/v1', keyRequired: true, fixedUrl: true },
  zai:               { protocol: 'openai-completions', endpoint: 'https://api.z.ai/api/coding/paas/v4', keyRequired: true, fixedUrl: true },
  bailian:           { protocol: 'dashscope-image', endpoint: '', keyRequired: true, fixedUrl: false },
  'zai-coding-cn':     { protocol: 'openai-completions', endpoint: 'https://open.bigmodel.cn/api/coding/paas/v4', keyRequired: true, fixedUrl: true }
}
const PROVIDER_IDS = Object.keys(PROVIDERS)

const FALLBACK_PROVIDERS = {
  ovhcloud: { endpoint: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', protocol: 'openai-completions', keyRequired: false }
}
const OVHCLOUD_DEFAULT_MODELS = ['Qwen3.5-397B-A17B', 'Qwen2.5-VL-72B-Instruct', 'Qwen3.6-27B', 'Mistral-Small-3.2-24B-Instruct-2506', 'Qwen3.5-9B']
const defaultFallbackConfig = () => ({
  provider: 'ovhcloud',
  models: [...OVHCLOUD_DEFAULT_MODELS],
  timeoutMs: 120000,
  // v2.17: user-facing kill switch. When off, the keyless fallback chain is
  // skipped entirely (a weak fallback model is worse than a hard failure for
  // pixel-art / fine-detail work).
  enabled: true
})

const defaultGlobalConfig = () => ({
  backoffBase: 800,
  backoffMax: 5000,
  backoff429Base: 2000,
  backoff429Max: 10000,
  retryStatusCodes: '402,408,429,500,502,503,504,NET',
  verifyReminder: false,
  // v2.11.3: when on, tools + imggen verify reminder adapt to the current
  // conversation model's image modality; when off, always analyze_image path.
  dynamicMultimodalAdapt: true,
  // v2.20: "native vision first" is ON by default. A model that declares image
  // input is asked to use its own vision first; analyze_image is denied unless
  // it reports a real no-vision case or a special need (review/recheck, etc.)
  // via native_vision_failed:true. Explicit false in saved config is preserved.
  nativeVisionGate: true,
  // v2.17: per-module prompt overrides ('' = built-in default).
  prompts: {},
  // v2.18: hard cap on how many images ONE analyze_image call may carry.
  // 1 = the pre-v2.18 single-image behaviour; enforced in execute(), not by prompt.
  analyzeImageMaxCount: 6,
  // v2.22: opt-in "vision analysis for review". When ON, the native-vision
  // branch is appended to the VLM prompt so a model that can already see uses
  // analyze_image only as a precision review tool. Default OFF.
  visionReview: false,
  // v2.12: client-side render caps (px) for show_image image / video previews.
  showImageMaxHeight: 420,
  showVideoMaxHeight: 360
})

// ---------- v2.17: plugin prompt layer ----------
// Every module contribution is a short instruction block that is used verbatim
// as the tool descriptions' complement. Rules: no plugin internals ("dynamic
// multimodal adaptation", "mirror", "fallback"), no duplication of what the
// tool schema already says, one short paragraph each.
const PROMPT_KEYS = ['vlm', 'toolkit', 'imggen', 'video', 'voice']
const PROMPT_MAX_CHARS = 4000
const DEFAULT_PROMPTS = {
  vlm: '你自身没有视觉能力时，用 analyze_image 看图（该工具接入另一个强视觉模型，所以需要传 image_path / attachment_id 并给出具体问题，但可能存在模型与模型之间传录导致的信息流失，注意问题是否能够得到准确的回答）。多图对照用 image_paths / attachment_ids 按顺序传入，并用「图1/图2…」指代；单次最多 {{max}} 张，超出直接拒绝。只比像素差异用 image_diff；已有结论不要重复调用；show_image 把本地图片展示给用户。',
  toolkit: '视觉工具箱是本地计算，无需额外配置：zoom_image 放大局部、sample_colors 取色值、image_diff 比对两图差异与位移、ocr_image 精确识字、detect_elements 定位控件坐标。判断像素素材或 UI 是否错位、颜色尺寸是否对时，先用这些量化工具再下结论。',
  imggen: '用 generate_image 生成图片；生成后必须自己看（或 analyze_image）确认符合需求，不符合就改 prompt 重新生成，不要直接交付未验证的图。',
  video: '用 generate_video 生成视频（t2v 只需 prompt，i2v 传 image）。提交前确认时长、比例、首帧，提交后等待结果，不要重复提交同一任务。',
  voice: 'speak 把文本合成语音，transcribe 把音频转文字（音频不要用 analyze_media），克隆音色先 clone_voice。'
}

// v2.22: opt-in add-on for models that CAN see. Kept outside DEFAULT_PROMPTS so
// the editable vlm prompt stays focused on the no-vision case; the user toggle
// `globalConfig.visionReview` injects this fixed sentence verbatim.
const VISION_REVIEW_PROMPT = '你自身能看图时，直接看即可，该工具接入强视觉模型，只有需要像素级细节、精确色值/坐标、图内文字、UI 布局等更精确分析时才用它辅助作为图像审查工具。'

function normalizePrompts(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of PROMPT_KEYS) {
    const v = raw[key]
    if (typeof v === 'string' && v.trim().length > 0) out[key] = v.trim().slice(0, PROMPT_MAX_CHARS)
  }
  return out
}

/** Effective prompt for one module: user override, else built-in default. */
function promptTextFor(gc, key) {
  const raw = gc && gc.prompts && typeof gc.prompts === 'object' ? gc.prompts[key] : undefined
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  return DEFAULT_PROMPTS[key] || ''
}

/** True when the user replaced this module's built-in prompt. */
const hasPromptOverride = (gc, key) => !!(gc && gc.prompts && typeof gc.prompts[key] === 'string' && gc.prompts[key].trim().length > 0)

const clampTimeout = (v, def = 120000) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 1000 && n <= 3600000 ? Math.floor(n) : def
}

// v2.12: media display max-height clamp (64-2000 px); ''/null/junk → default.
const clampMaxHeight = (v, def) => {
  if (v === null || v === undefined || v === '') return def
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(64, Math.min(2000, Math.floor(n))) : def
}

// v2.18: analyze_image 单次图片张数硬上限。下限固定 1（= 只能单图，v2.17 行为），
// 上限 20（超过无实际意义且请求体过大）。非法值回落到 6。
const ANALYZE_IMAGE_MAX_HARD = 20
const ANALYZE_IMAGE_MAX_DEFAULT = 6
const clampAnalyzeImageMaxCount = (v, def = ANALYZE_IMAGE_MAX_DEFAULT) => {
  if (v === null || v === undefined || v === '') return def
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return def
  return Math.max(1, Math.min(ANALYZE_IMAGE_MAX_HARD, n))
}
// 多图请求的合计字节上限：单张仍受 MAX_IMAGE_BYTES(20MB) 约束，合计再压一道，
// 避免 6×20MB 把请求体和内存同时撑爆。
const MAX_IMAGES_TOTAL_BYTES = 40 * 1024 * 1024

// ---------- imggen (image generation) config model ----------
const IMGGEN_PROTOCOLS = ['openai-images', 'openai-completions', 'dashscope-image', 'comfyui-image']
const VISION_TOOL_NAMES = ['zoom_image', 'sample_colors', 'image_diff', 'ocr_image', 'detect_elements', 'show_image', 'show_video']

const defaultImggenConfig = () => ({
  provider: 'custom',
  protocol: 'openai-images',
  endpoint: '',
  apiPath: '',
  apiKey: '',
  model: '',
  vae: '', // v2.8: VAELoader file (empty = not injected, use workflow/integrated VAE)
  clip: '', // v2.8: CLIPLoader file (empty = not injected)
  timeoutMs: 300000,
  retryCount: 2,
  responseFormat: 'auto', // 'auto' | 'b64_json' | 'url'
  filterImageModels: true,
  comfyWorkflows: [], // v2.7: multi-workflow list [{id,name,workflow,mapping,steps,cfg,scheduler,seed}]
  activeComfyWorkflow: '' // v2.7: id of active workflow, '' = none
})

const COMFY_MAPPING_KEYS = ['sampler', 'checkpoint', 'unet', 'vae', 'clip', 'latent', 'positive', 'negative']

function normalizeImggenConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultImggenConfig()
  const provider = PROVIDER_IDS.includes(raw.provider) ? raw.provider : 'custom'
  // bailian（阿里云百炼）始终走 DashScope 原生协议；comfyui 固定走 ComfyUI 协议（UI 隐藏 protocol 字段）
  const protocol = provider === 'bailian' ? 'dashscope-image' : provider === 'comfyui' ? 'comfyui-image' : (IMGGEN_PROTOCOLS.includes(raw.protocol) ? raw.protocol : 'openai-images')
  const retryRaw = Math.floor(Number(raw.retryCount))
  return {
    provider,
    protocol,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    apiPath: typeof raw.apiPath === 'string' ? raw.apiPath : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    vae: typeof raw.vae === 'string' ? raw.vae : '',
    clip: typeof raw.clip === 'string' ? raw.clip : '',
    timeoutMs: clampTimeout(raw.timeoutMs, 300000),
    retryCount: Number.isFinite(retryRaw) && retryRaw > 0 ? Math.min(retryRaw, 10) : 2,
    responseFormat: ['auto', 'b64_json', 'url'].includes(raw.responseFormat) ? raw.responseFormat : 'auto',
    filterImageModels: raw.filterImageModels !== false,
    comfyWorkflows: Array.isArray(raw.comfyWorkflows) ? raw.comfyWorkflows : [],
    activeComfyWorkflow: typeof raw.activeComfyWorkflow === 'string' ? raw.activeComfyWorkflow : ''
  }
}

const maskedImggen = (c) => ({
  provider: c.provider,
  protocol: c.protocol,
  endpoint: c.endpoint,
  apiPath: c.apiPath,
  model: c.model,
  vae: c.vae,
  clip: c.clip,
  timeoutMs: c.timeoutMs,
  retryCount: c.retryCount,
  responseFormat: c.responseFormat,
  filterImageModels: c.filterImageModels,
  comfyWorkflows: c.comfyWorkflows || [],
  activeComfyWorkflow: c.activeComfyWorkflow || '',
  apiKeySet: c.apiKey !== ''
})

function isImggenConfigValid(c) {
  if (!c) return false
  const meta = PROVIDERS[c.provider]
  // 固定供应商的 endpoint 始终是内置的（非空），不看存储值
  const endpoint = (meta && meta.fixedUrl) ? meta.endpoint : c.endpoint
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false
  if (typeof c.model !== 'string' || c.model.trim() === '') return false
  if (meta && !meta.keyRequired) return true // 仅 Ollama 等免 Key 供应商
  return typeof c.apiKey === 'string' && c.apiKey !== ''
}

// ---------- video (video generation) config model (v2.8) ----------
// Video generation is ALWAYS an async task protocol (submit -> poll task ->
// fetch result URL), unlike image generation. The tool is registered ONLY
// when videoEnabled is on AND at least one card's config is valid (v2.15:
// isVideoLive) — an invalid config means the tool schema is never injected
// into the model prompt (0 token cost), exactly like generate_image.
const VIDEO_PROVIDERS = {
  custom:    { protocol: 'openai-videos', endpoint: '', keyRequired: true, fixedUrl: false, fixedProtocol: false },
  agnes:     { protocol: 'openai-videos', endpoint: 'https://apihub.agnes-ai.com/v1', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  'agnes-cn':{ protocol: 'openai-videos', endpoint: 'https://api.agnes-ai.cn/v1', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  // 阿里云百炼：endpoint 可编辑（支持 workspace 专属域名），协议固定 DashScope 原生
  dashscope: { protocol: 'dashscope-video', endpoint: 'https://dashscope.aliyuncs.com', keyRequired: true, fixedUrl: false, fixedProtocol: true },
  // 可灵：apiKey 格式 AccessKey|SecretKey（JWT HS256 鉴权）
  kling:     { protocol: 'kling-video', endpoint: 'https://api.klingai.com', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  volc:      { protocol: 'volc-video', endpoint: 'https://ark.cn-beijing.volces.com', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  minimax:   { protocol: 'minimax-video', endpoint: 'https://api.minimaxi.com', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  // 通义千问（Qwen）Token Plan：走百炼（DashScope）通道，同 dashscope 供应商规则。
  // 协议固定 dashscope-video（原生异步任务），endpoint 可编辑（支持 workspace 专属域名）。
  'qwen-token-plan':   { protocol: 'dashscope-video', endpoint: 'https://dashscope.aliyuncs.com', keyRequired: true, fixedUrl: false, fixedProtocol: true },
  'qwen-token-plan-cn':{ protocol: 'dashscope-video', endpoint: 'https://dashscope.aliyuncs.com', keyRequired: true, fixedUrl: false, fixedProtocol: true }
}
const VIDEO_PROVIDER_IDS = Object.keys(VIDEO_PROVIDERS)
const VIDEO_PROTOCOLS = ['openai-videos', 'dashscope-video', 'kling-video', 'volc-video', 'minimax-video', 'async-task', CUSTOM_ADAPTER_PROTOCOL]
const VIDEO_ASPECT_RATIOS = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '1:1': { width: 768, height: 768 },
  '4:3': { width: 1024, height: 768 },
  '3:4': { width: 768, height: 1024 }
}

const defaultVideoConfig = () => ({
  provider: 'custom',
  protocol: 'openai-videos',
  endpoint: '',
  apiKey: '',
  model: '',
  timeoutMs: 600000,
  pollIntervalMs: 5000,
  retryCount: 1,
  filterVideoModels: true,
  seconds: 5,
  aspectRatio: '16:9',
  resolution: '720p',
  // async-task 专属字段（openai-videos 的 base 已含 /v1，故路径用 /videos）
  submitPath: '/videos',
  pollPath: '/videos',
  taskIdField: '',
  statusField: 'status',
  resultField: 'metadata.url',
  doneStatus: 'completed',
  // custom-adapter: JS object expression implementing submit/poll contract
  adapterCode: ''
})

function normalizeVideoConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultVideoConfig()
  const provider = VIDEO_PROVIDER_IDS.includes(raw.provider) ? raw.provider : 'custom'
  const meta = VIDEO_PROVIDERS[provider]
  // 内置供应商协议锁定；custom 允许用户选择任何协议
  const protocol = meta && meta.fixedProtocol
    ? meta.protocol
    : (VIDEO_PROTOCOLS.includes(raw.protocol) ? raw.protocol : 'openai-videos')
  const piRaw = Math.floor(Number(raw.pollIntervalMs))
  const secRaw = Math.floor(Number(raw.seconds))
  return {
    provider,
    protocol,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    timeoutMs: clampTimeout(raw.timeoutMs, 600000),
    pollIntervalMs: Number.isFinite(piRaw) && piRaw >= 1000 ? Math.min(piRaw, 60000) : 5000,
    retryCount: Number.isFinite(Number(raw.retryCount)) && Number(raw.retryCount) > 0 ? Math.min(Math.floor(Number(raw.retryCount)), 5) : 1,
    filterVideoModels: raw.filterVideoModels !== false,
    seconds: Number.isFinite(secRaw) && secRaw > 0 ? Math.min(secRaw, 30) : 5,
    aspectRatio: VIDEO_ASPECT_RATIOS[raw.aspectRatio] ? raw.aspectRatio : '16:9',
    resolution: /^(720p|1080p|768p)$/i.test(String(raw.resolution)) ? String(raw.resolution).toLowerCase() : '720p',
    submitPath: typeof raw.submitPath === 'string' ? raw.submitPath : '/videos',
    pollPath: typeof raw.pollPath === 'string' ? raw.pollPath : '/videos',
    taskIdField: typeof raw.taskIdField === 'string' ? raw.taskIdField : '',
    statusField: typeof raw.statusField === 'string' && raw.statusField.trim() ? raw.statusField : 'status',
    resultField: typeof raw.resultField === 'string' && raw.resultField.trim() ? raw.resultField : 'metadata.url',
    doneStatus: typeof raw.doneStatus === 'string' && raw.doneStatus.trim() ? raw.doneStatus : 'completed',
    adapterCode: typeof raw.adapterCode === 'string' ? raw.adapterCode : ''
  }
}

const maskedVideo = (c) => ({
  provider: c.provider,
  protocol: c.protocol,
  endpoint: c.endpoint,
  model: c.model,
  timeoutMs: c.timeoutMs,
  pollIntervalMs: c.pollIntervalMs,
  retryCount: c.retryCount,
  filterVideoModels: c.filterVideoModels,
  seconds: c.seconds,
  aspectRatio: c.aspectRatio,
  resolution: c.resolution,
  submitPath: c.submitPath,
  pollPath: c.pollPath,
  taskIdField: c.taskIdField,
  statusField: c.statusField,
  resultField: c.resultField,
  doneStatus: c.doneStatus,
  adapterCodeSet: typeof c.adapterCode === 'string' && c.adapterCode.trim().length > 0,
  apiKeySet: c.apiKey !== ''
})

function isVideoConfigValid(c) {
  if (!c) return false
  // custom-adapter: endpoint + adapterCode required; apiKey/model optional
  // (some platforms need neither key nor model id).
  if (c.protocol === CUSTOM_ADAPTER_PROTOCOL) {
    if (typeof c.endpoint !== 'string' || c.endpoint.trim() === '') return false
    if (typeof c.adapterCode !== 'string' || c.adapterCode.trim() === '') return false
    const v = validateCustomAdapter(c.adapterCode)
    return v.ok === true
  }
  const meta = VIDEO_PROVIDERS[c.provider]
  const endpoint = (meta && meta.fixedUrl) ? meta.endpoint : c.endpoint
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false
  if (typeof c.model !== 'string' || c.model.trim() === '') return false
  if (typeof c.apiKey !== 'string' || c.apiKey === '') return false
  // 可灵用 AccessKey|SecretKey 双段 JWT 鉴权
  if (c.provider === 'kling' && !String(c.apiKey).includes('|')) return false
  return true
}

function applyVideoConfigField(config, field, value) {
  if (field === 'provider' && VIDEO_PROVIDER_IDS.includes(value)) {
    config.provider = value
    const vmeta = VIDEO_PROVIDERS[value]
    if (vmeta) {
      config.protocol = vmeta.protocol
      if (vmeta.fixedUrl) config.endpoint = vmeta.endpoint
      else if (!vmeta.fixedUrl && !String(config.endpoint || '').trim()) config.endpoint = vmeta.endpoint
    }
  } else if (field === 'protocol' && VIDEO_PROTOCOLS.includes(value)) config.protocol = value
  else if (field === 'endpoint') config.endpoint = String(value || '').trim()
  else if (field === 'model') config.model = String(value || '').trim()
  else if (field === 'apiKey') {
    if (typeof value === 'string' && value.length > 0) config.apiKey = value
    else if (value === null) config.apiKey = ''
  } else if (field === 'timeoutMs') config.timeoutMs = clampTimeout(value, 600000)
  else if (field === 'pollIntervalMs') config.pollIntervalMs = Number.isFinite(Number(value)) && Number(value) > 0 ? Math.max(1000, Math.min(Math.floor(Number(value)), 60000)) : 5000
  else if (field === 'retryCount') config.retryCount = Math.max(1, Math.min(Math.floor(Number(value) || 1), 5))
  else if (field === 'filterVideoModels') config.filterVideoModels = value === true
  else if (field === 'seconds') config.seconds = Math.max(1, Math.min(Math.floor(Number(value) || 5), 30))
  else if (field === 'aspectRatio' && VIDEO_ASPECT_RATIOS[value]) config.aspectRatio = value
  else if (field === 'resolution' && /^(720p|1080p|768p)$/i.test(String(value))) config.resolution = String(value).toLowerCase()
  else if (field === 'submitPath') config.submitPath = String(value || '').trim()
  else if (field === 'pollPath') config.pollPath = String(value || '').trim()
  else if (field === 'taskIdField') config.taskIdField = String(value || '').trim()
  else if (field === 'statusField') config.statusField = String(value || 'status').trim()
  else if (field === 'resultField') config.resultField = String(value || 'metadata.url').trim()
  else if (field === 'doneStatus') config.doneStatus = String(value || 'completed').trim()
  else if (field === 'adapterCode') config.adapterCode = typeof value === 'string' ? value : ''
}

// ---------- voice (TTS) config model (v2.9) ----------
// Voice synthesis mirrors the video module's pattern: provider preset table,
// normalize/validate/mask helpers, registered only when isVoiceLive (switch on
// + valid config) — an off switch or invalid config means zero token cost.
const VOICE_PROVIDERS = {
  mimo:      { protocol: 'mimo-tts', endpoint: 'https://api.xiaomimimo.com/v1', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  minimax:   { protocol: 'minimax-tts', endpoint: 'https://api.minimaxi.com', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  doubao:    { protocol: 'doubao-tts', endpoint: 'https://openspeech.bytedance.com', keyRequired: true, fixedUrl: true, fixedProtocol: true },
  indextts:  { protocol: 'indextts-tts', endpoint: 'http://127.0.0.1:7880', keyRequired: false, fixedUrl: true, fixedProtocol: true },
  gptsovits: { protocol: 'gptsovits-tts', endpoint: 'http://127.0.0.1:9880', keyRequired: false, fixedUrl: true, fixedProtocol: true },
  voxcpm:    { protocol: 'voxcpm-tts', endpoint: 'http://127.0.0.1:8000', keyRequired: false, fixedUrl: true, fixedProtocol: true },
  'tts-webui':{ protocol: 'openai-speech', endpoint: '', keyRequired: false, fixedUrl: false, fixedProtocol: false }
}
const VOICE_PROVIDER_IDS = Object.keys(VOICE_PROVIDERS)
const VOICE_PROTOCOLS = ['mimo-tts', 'minimax-tts', 'doubao-tts', 'indextts-tts', 'gptsovits-tts', 'voxcpm-tts', 'openai-speech']

// ---------- voice STT config model (v2.13) ----------
// Speech-to-text is one protocol (OpenAI-compatible /audio/transcriptions) across
// providers. maxBytes = 0 means "no vendor cap enforced" (local FunASR / custom).
const STT_PROVIDERS = {
  openai:      { protocol: 'openai-stt', endpoint: 'https://api.openai.com/v1',      keyRequired: true,  fixedUrl: true,  fixedProtocol: true, maxBytes: 25 * 1024 * 1024, models: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'] },
  groq:        { protocol: 'openai-stt', endpoint: 'https://api.groq.com/openai/v1', keyRequired: true,  fixedUrl: true,  fixedProtocol: true, maxBytes: 25 * 1024 * 1024, models: ['whisper-large-v3-turbo', 'whisper-large-v3'] },
  siliconflow: { protocol: 'openai-stt', endpoint: 'https://api.siliconflow.cn/v1',  keyRequired: true,  fixedUrl: true,  fixedProtocol: true, maxBytes: 50 * 1024 * 1024, models: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'] },
  funasr:      { protocol: 'openai-stt', endpoint: 'http://127.0.0.1:8000/v1',       keyRequired: false, fixedUrl: true,  fixedProtocol: true, maxBytes: 0, models: ['sensevoice'] },
  custom:      { protocol: 'openai-stt', endpoint: '',                               keyRequired: false, fixedUrl: false, fixedProtocol: true, maxBytes: 0, models: [] }
}
const STT_PROVIDER_IDS = Object.keys(STT_PROVIDERS)
const STT_PROTOCOLS = ['openai-stt']
const STT_OUTPUT_MODES = ['text', 'timestamps', 'srt', 'vtt']
const STT_AUDIO_EXTS = ['.mp3', '.mp4', '.mpeg', '.mpga', '.m4a', '.wav', '.webm', '.flac', '.ogg', '.oga', '.opus', '.aac']
const MIMO_PRESET_VOICES = ['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean']
const MINIMAX_PRESET_VOICES_FALLBACK = [
  'English_Graceful_Lady', 'English_Insightful_Speaker', 'English_radiant_girl',
  'English_Persuasive_Man', 'English_Lucky_Robot', 'Wise_Woman',
  'cute_boy', 'lovely_girl', 'Friendly_Person', 'Inspirational_girl',
  'Deep_Voice_Man', 'sweet_girl'
]

const defaultVoiceConfig = () => ({
  provider: 'mimo',
  protocol: 'mimo-tts',
  endpoint: 'https://api.xiaomimimo.com/v1',
  apiKey: '',
  model: '',
  voiceId: 'mimo_default',
  timeoutMs: 120000,
  styleInstruction: '',
  singMode: false,
  optimizeText: false,
  voiceSamplePath: '',
  outputFormat: 'wav',
  streamOutput: false,
  filterVoiceModels: true,
  retryCount: 1,
  appId: '',
  accessKey: '',
  emoStrategy: '',
  emoWeight: '',
  mode: 'clone',
  region: 'cn',
  apiVersion: 'v1',
  gptModel: '',
  sovitsModel: '',
  refAudioPath: '',
  refText: '',
  promptLang: '中文',
  textLang: '中文'
})

function normalizeVoiceConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultVoiceConfig()
  const provider = VOICE_PROVIDER_IDS.includes(raw.provider) ? raw.provider : 'mimo'
  const meta = VOICE_PROVIDERS[provider]
  const protocol = meta && meta.fixedProtocol
    ? meta.protocol
    : (VOICE_PROTOCOLS.includes(raw.protocol) ? raw.protocol : 'mimo-tts')
  return {
    provider,
    protocol,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    voiceId: typeof raw.voiceId === 'string' ? raw.voiceId : 'mimo_default',
    timeoutMs: clampTimeout(raw.timeoutMs, 120000),
    styleInstruction: typeof raw.styleInstruction === 'string' ? raw.styleInstruction : '',
    singMode: raw.singMode === true,
    optimizeText: raw.optimizeText === true,
    voiceSamplePath: typeof raw.voiceSamplePath === 'string' ? raw.voiceSamplePath : '',
    outputFormat: typeof raw.outputFormat === 'string' ? raw.outputFormat : 'wav',
    streamOutput: raw.streamOutput === true,
    filterVoiceModels: raw.filterVoiceModels === false ? false : true,
    retryCount: Number.isFinite(Number(raw.retryCount)) && Number(raw.retryCount) >= 1 ? Math.floor(Number(raw.retryCount)) : 1,
    appId: typeof raw.appId === 'string' ? raw.appId : '',
    accessKey: typeof raw.accessKey === 'string' ? raw.accessKey : '',
    emoStrategy: typeof raw.emoStrategy === 'string' ? raw.emoStrategy : '',
    emoWeight: typeof raw.emoWeight === 'string' ? raw.emoWeight : '',
    mode: typeof raw.mode === 'string' ? raw.mode : 'clone',
    region: typeof raw.region === 'string' ? raw.region : 'cn',
    apiVersion: typeof raw.apiVersion === 'string' ? raw.apiVersion : 'v1',
    gptModel: typeof raw.gptModel === 'string' ? raw.gptModel : '',
    sovitsModel: typeof raw.sovitsModel === 'string' ? raw.sovitsModel : '',
    refAudioPath: typeof raw.refAudioPath === 'string' ? raw.refAudioPath : '',
    refText: typeof raw.refText === 'string' ? raw.refText : '',
    promptLang: typeof raw.promptLang === 'string' ? raw.promptLang : '中文',
    textLang: typeof raw.textLang === 'string' ? raw.textLang : '中文'
  }
}

const maskedVoice = (c) => ({
  provider: c.provider,
  protocol: c.protocol,
  endpoint: c.endpoint,
  model: c.model,
  voiceId: c.voiceId,
  timeoutMs: c.timeoutMs,
  styleInstruction: c.styleInstruction,
  singMode: c.singMode,
  optimizeText: c.optimizeText,
  voiceSamplePath: c.voiceSamplePath,
  outputFormat: c.outputFormat,
  streamOutput: c.streamOutput === true,
  filterVoiceModels: c.filterVoiceModels === false ? false : true,
  retryCount: c.retryCount,
  appId: c.appId,
  accessKey: c.accessKey,
  emoStrategy: c.emoStrategy,
  emoWeight: c.emoWeight,
  mode: c.mode,
  region: c.region,
  apiVersion: c.apiVersion || 'v1',
  gptModel: c.gptModel || '',
  sovitsModel: c.sovitsModel || '',
  refAudioPath: c.refAudioPath || '',
  refText: c.refText || '',
  promptLang: c.promptLang || '中文',
  textLang: c.textLang || '中文',
  apiKeySet: c.apiKey !== ''
})

function isVoiceConfigValid(c) {
  if (!c) return false
  const meta = VOICE_PROVIDERS[c.provider]
  const endpoint = (meta && meta.fixedUrl) ? meta.endpoint : c.endpoint
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false
  if (typeof c.model !== 'string' || c.model.trim() === '') return false
  if (meta && meta.keyRequired !== false) {
    // v2.9.12: doubao V1 = appId/accessToken in presets (skip key check); V3 = apiKey required
    if (c.provider === 'doubao') {
      // v2.9.13: 双区独立鉴权 — 上方生成语音区本身必须自足：V1 = App ID + Access Token；V3 = KEY
      if (c.apiVersion === 'v3') {
        if (typeof c.apiKey !== 'string' || c.apiKey === '') return false
      } else {
        if (typeof c.appId !== 'string' || c.appId === '') return false
        if (typeof c.accessKey !== 'string' || c.accessKey === '') return false
      }
    } else {
      if (typeof c.apiKey !== 'string' || c.apiKey === '') return false
      }
  }
  return true
}

// ---------- voice STT helpers (v2.13) ----------
// Mirrors the TTS four-piece set above. STT lives in the voiceConfigStt
// namespace; default provider is local FunASR so a fresh install needs zero
// accounts (zero-account default).
const defaultSttConfig = () => ({
  provider: 'funasr',
  protocol: 'openai-stt',
  endpoint: 'http://127.0.0.1:8000/v1',
  apiKey: '',
  model: 'sensevoice',
  timeoutMs: 120000,
  retryCount: 1,
  language: '',
  outputMode: 'text',
  hotwords: '',
  extraParams: ''
})

function normalizeSttConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultSttConfig()
  // Legacy TTS-shaped voiceConfigStt (provider=mimo etc.) silently falls back to
  // the FunASR default instead of throwing — old configs must keep loading.
  const provider = STT_PROVIDER_IDS.includes(raw.provider) ? raw.provider : 'funasr'
  return {
    provider,
    protocol: 'openai-stt',
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    timeoutMs: clampTimeout(raw.timeoutMs, 120000),
    retryCount: Math.max(1, Math.min(Math.floor(Number(raw.retryCount) || 1), 10)),
    language: typeof raw.language === 'string' ? raw.language : '',
    outputMode: STT_OUTPUT_MODES.includes(raw.outputMode) ? raw.outputMode : 'text',
    hotwords: typeof raw.hotwords === 'string' ? raw.hotwords : '',
    extraParams: typeof raw.extraParams === 'string' ? raw.extraParams : ''
  }
}

const maskedStt = (c) => ({
  provider: c.provider,
  protocol: c.protocol,
  endpoint: c.endpoint,
  model: c.model,
  timeoutMs: c.timeoutMs,
  retryCount: c.retryCount,
  language: c.language,
  outputMode: c.outputMode,
  hotwords: c.hotwords,
  extraParams: c.extraParams,
  apiKeySet: c.apiKey !== ''
})

function isSttConfigValid(c) {
  if (!c) return false
  const meta = STT_PROVIDERS[c.provider]
  if (!meta) return false
  const endpoint = meta.fixedUrl ? meta.endpoint : c.endpoint
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false
  if (typeof c.model !== 'string' || c.model.trim() === '') return false
  if (meta.keyRequired !== false) {
    if (typeof c.apiKey !== 'string' || c.apiKey === '') return false
  }
  return true
}

// ---------- video engine: pure helpers (exported for unit tests) ----------
// Resolve dotted paths like "metadata.url" from a poll response body.
function pathGet(obj, path) {
  if (!obj || typeof obj !== 'object' || !path) return undefined
  let cur = obj
  for (const seg of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[seg]
  }
  return cur
}

// Agnes Video: seconds -> num_frames (8n+1, 24fps, capped at 441)
function agnesNumFrames(seconds) {
  const fps = 24
  const target = Math.max(1, Math.floor(Number(seconds) || 5)) * fps
  const frames = Math.min(441, Math.max(9, Math.ceil((target - 1) / 8) * 8 + 1))
  return frames
}

// Kling: HS256 JWT (AccessKey | SecretKey), no external dependency.
function klingJwt(ak, sk) {
  const header = { alg: 'HS256', typ: 'JWT' }
  const now = Math.floor(Date.now() / 1000)
  const payload = { iss: ak, exp: now + 1800, nbf: now - 5 }
  const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const data = b64url(header) + '.' + b64url(payload)
  const sig = createHmac('sha256', String(sk)).update(data).digest('base64url')
  return data + '.' + sig
}

// Effective video base URL: fixed providers use their baked-in endpoint.
function videoBase(cfg) {
  const meta = VIDEO_PROVIDERS[cfg.provider]
  const ep = (meta && meta.fixedUrl) ? meta.endpoint : cfg.endpoint
  const base = String(ep || '').trim().replace(/\/+$/, '')
  // openai 族协议要求 /v1 前缀（如 agnes-ai.cn 无 /v1 路径会被 Cloudflare 403）
  if (cfg.protocol === 'openai-videos' && !/\/v[0-9]+$/.test(base)) return base + '/v1'
  return base
}

// DashScope native base for video: 必须使用 /api/v1 原生路径。workspace 专属域名
// (ws-*.maas.aliyuncs.com) 与公网域名 (dashscope.aliyuncs.com) 均支持该路径；
// 切勿把 workspace 域名改写成 dashscope.aliyuncs.com（那是无 workspace 的公网域名，
// 会拒绝 workspace 级 key，导致"非法 URL / url error"）。仅做 /api/v1 后缀归一。
function dashscopeVideoBase(cfg) {
  const meta = VIDEO_PROVIDERS[cfg.provider]
  const ep = (meta && meta.fixedUrl) ? meta.endpoint : cfg.endpoint
  const base = String(ep || '').trim().replace(/\/+$/, '')
  if (/\/api\/v[0-9]+$/.test(base)) return base
  if (/\/compatible-mode\/v[0-9]+$/.test(base)) return base.replace(/\/compatible-mode\/v[0-9]+$/, '/api/v1')
  if (/\/v[0-9]+$/.test(base)) return base.replace(/\/v[0-9]+$/, '/api/v1')
  return base + '/api/v1'
}

// v2.12: DashScope official file upload — 3-step (getPolicy → OSS multipart → oss:// URL)
// Used for videoedit/r2v where local video files need to be uploaded to get a DashScope-usable URL.
// Docs: https://help.aliyun.com/zh/model-studio/get-temporary-file-url
async function dashscopeUploadFile(cfg, filePath) {
  const { readFileSync } = await import('node:fs')
  const { basename } = await import('node:path')
  // Step 1: get upload policy
  const policyUrl = dashscopeVideoBase(cfg) + '/uploads?action=getPolicy&model=' + encodeURIComponent(cfg.model)
  const policyRes = await httpJson(policyUrl, 'GET', {
    Authorization: 'Bearer ' + cfg.apiKey,
    Accept: 'application/json'
  }, null, 30000)
  if (!policyRes.ok || !policyRes.body || !policyRes.body.data) {
    throw new Error('generate_video: DashScope 上传凭证获取失败: ' + String(policyRes.message || '').slice(0, 300))
  }
  const d = policyRes.body.data
  const { policy, signature, upload_dir, upload_host, oss_access_key_id, x_oss_object_acl, x_oss_forbid_overwrite, max_file_size_mb } = d
  // Step 2: read file + check size
  const buf = readFileSync(filePath)
  const fileName = basename(filePath)
  const maxBytes = Number(max_file_size_mb) * 1024 * 1024
  if (buf.length > maxBytes) {
    throw new Error('generate_video: 文件 ' + fileName + ' 超过 DashScope 上传限制 ' + max_file_size_mb + 'MB')
  }
  const key = upload_dir + '/' + fileName
  // Step 3: upload to OSS via multipart/form-data (native fetch + FormData, Node 18+)
  const form = new FormData()
  form.append('OSSAccessKeyId', oss_access_key_id)
  form.append('policy', policy)
  form.append('Signature', signature)
  form.append('key', key)
  form.append('x-oss-object-acl', x_oss_object_acl)
  form.append('x-oss-forbid-overwrite', x_oss_forbid_overwrite)
  form.append('success_action_status', '200')
  form.append('file', new Blob([buf]), fileName)
  const upRes = await fetch(upload_host, { method: 'POST', body: form })
  if (!upRes.ok) {
    const errText = await upRes.text().catch(() => '')
    throw new Error('generate_video: DashScope OSS 上传失败 HTTP ' + upRes.status + ': ' + errText.slice(0, 500))
  }
  // Step 4: construct oss:// URL
  return 'oss://' + key
}

// 百炼原生模型列表 URL（文档第6章）：必须用 /api/v1/models，并按 capabilities=VG
// 过滤出视频生成模型。依赖 dashscopeVideoBase 完成 URL 后缀归一/替换——它会把用户链接里
// 不适配视频接口的兼容后缀（如 /compatible-mode/v1）在程序内部替换为原生 /api/v1 路径。
function dashscopeModelsUrl(cfg) {
  return dashscopeVideoBase(cfg) + '/models?capabilities=VG&page_size=100'
}

// 解析百炼原生 /api/v1/models 响应（文档第6.4章：body.output.models[].model），
// 提取模型 ID 列表。每个元素可能是字符串，或 { model, id, name } 对象。
function parseDashscopeModelList(body) {
  const out = (body && body.output && Array.isArray(body.output.models)) ? body.output.models : []
  return out.map((m) => (typeof m === 'string' ? m : (m && (m.model || m.id || m.name)) || '')).filter(Boolean)
}

// Video model list filter: keep video-family names (i2v/t2v/wan/sora/etc.),
// explicitly exclude image-generation markers so wan2.2-t2i / wanx 系 / seedream
// / cogview etc. never leak into the video model dropdown.
function filterVideoModelIds(ids) {
  if (!Array.isArray(ids)) return []
  return ids.filter((id) => {
    if (/t2i|wanx|image|img|seedream|dall|flux|cogview/i.test(id)) return false
    return /t2v|i2v|video|sora|wan|kling|hailuo|seedance|cogvideo|veo|vidu/i.test(id)
  })
}

// v2.13 STT model list filter: keep speech-family names. Empty filter result
// falls back to the unfiltered list — a provider whose model names contain none
// of the keywords (e.g. a local FunASR exposing "iic/xxx") must still show
// something pickable rather than an empty dropdown. ponytail: keyword heuristic;
// upgrade to a per-provider allowlist only if a provider ships noise we must hide.
function filterSttModelIds(ids) {
  if (!Array.isArray(ids)) return []
  const hit = ids.filter((id) => /whisper|transcribe|asr|sensevoice|paraformer|speech/i.test(String(id)))
  return hit.length > 0 ? hit : ids
}

// v2.11: Detect DashScope wan2.7 model mode from model name string.
// Returns 'videoedit' | 'r2v' | 'i2v' | 't2v' | 'universal'.
// Order matters: videoedit first (contains 'video' which would match 'video' in other checks),
// then r2v, i2v, t2v, then universal fallback.
function dashscopeVideoMode(model) {
  const m = String(model || '').toLowerCase()
  if (m.includes('videoedit')) return 'videoedit'
  if (m.includes('r2v')) return 'r2v'
  if (m.includes('i2v')) return 'i2v'
  if (m.includes('t2v')) return 't2v'
  return 'universal'
}

// v2.11: Human-readable description of the current DashScope video mode for the tool definition.
function dashscopeModeDescription(model) {
  const mode = dashscopeVideoMode(model)
  switch (mode) {
    case 't2v': return '当前为文生视频（t2v）模式：只需 prompt 参数，不传 image。支持 ratio 参数。'
    case 'i2v': return '当前为图生视频（i2v）模式：传入 image 参数作为首帧（first_frame）。不传 ratio（输出跟随首帧比例）。'
    case 'r2v': return '当前为参考生视频（r2v）模式：image 参数作为参考图（reference_image），reference_video 参数作为参考视频。prompt 中用"图1/图2"指代参考图，"视频1"指代参考视频。'
    case 'videoedit': return '当前为视频编辑（videoedit）模式：reference_video 参数传入待编辑视频（公网 URL），image 参数可传参考图。prompt 描述编辑指令。duration 默认 0 表示沿用原视频时长。'
    default: return '当前为全能模式：可通过 extra_input/extra_parameters 自定义请求字段。image 参数作为 first_frame。'
  }
}

// Build the submit request for a protocol. `image` is {kind:'url'|'b64'|'dataUrl', value}
// or null for t2v. args: {prompt, seconds, aspectRatio, resolution}.
function buildVideoSubmit(cfg, args, image) {
  const prompt = String(args.prompt || '').trim()
  const seconds = Math.max(1, Math.min(Math.floor(Number(args.seconds) || cfg.seconds || 5), 30))
  const aspectRatio = VIDEO_ASPECT_RATIOS[args.aspectRatio] ? args.aspectRatio
    : (VIDEO_ASPECT_RATIOS[cfg.aspectRatio] ? cfg.aspectRatio : '16:9')
  const res = String(args.resolution || cfg.resolution || '720p').toLowerCase()
  const protocol = cfg.protocol
  const base = videoBase(cfg)
  const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' }
  const isAgnes = cfg.provider === 'agnes' || cfg.provider === 'agnes-cn'
  const size = VIDEO_ASPECT_RATIOS[aspectRatio] || { width: 1280, height: 720 }
  const imageDataUrl = image ? (image.kind === 'dataUrl' ? image.value : (image.kind === 'url' ? image.value : 'data:' + (image.mime || 'image/png') + ';base64,' + image.value)) : ''
  switch (protocol) {
    case 'openai-videos': {
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey
      const body = { model: cfg.model, prompt }
      if (image) body.image_url = image.kind === 'url' ? image.value : imageDataUrl
      if (isAgnes) {
        // Agnes Video V2.0 原生参数：num_frames(8n+1) + frame_rate + width/height
        body.num_frames = agnesNumFrames(seconds)
        body.frame_rate = 24
        body.width = size.width
        body.height = size.height
      } else {
        // 中转站通用 Sora 风格：size 字段
        body.size = size.width + 'x' + size.height
      }
      const sp = String(cfg.submitPath || '/videos').trim()
      const url = base + (sp.startsWith('/') ? sp : '/' + sp)
      return { url, method: 'POST', headers, body, i2v: !!image }
    }
    case 'dashscope-video': {
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey
      headers['X-DashScope-Async'] = 'enable'
      // v2.11: mode-aware body construction for wan2.7 t2v/i2v/r2v/videoedit + universal
      const mode = dashscopeVideoMode(cfg.model)
      const resDash = res === '1080p' ? '1080P' : '720P'
      const refVideoUrl = String(args.reference_video || '').trim()
      const imageUrl = image ? (image.kind === 'url' ? image.value : (image.kind === 'dataUrl' ? image.value : 'data:' + (image.mime || 'image/png') + ';base64,' + image.value)) : ''
      const input = { prompt }
      const parameters = {}
      let hasMediaInput = false
      switch (mode) {
        case 't2v':
          parameters.resolution = resDash
          parameters.ratio = aspectRatio
          parameters.duration = Math.max(2, Math.min(Number(seconds) || 5, 15))
          parameters.prompt_extend = true
          parameters.watermark = false
          break
        case 'i2v':
          if (imageUrl) { input.media = [{ type: 'first_frame', url: imageUrl }]; hasMediaInput = true }
          parameters.resolution = resDash
          parameters.duration = Math.max(2, Math.min(Number(seconds) || 5, 15))
          parameters.prompt_extend = true
          parameters.watermark = false
          break
        case 'r2v':
          {
            const media = []
            if (imageUrl) { media.push({ type: 'reference_image', url: imageUrl }); hasMediaInput = true }
            if (refVideoUrl) { media.push({ type: 'reference_video', url: refVideoUrl }); hasMediaInput = true }
            if (media.length > 0) input.media = media
          }
          parameters.resolution = resDash
          parameters.ratio = aspectRatio
          parameters.duration = refVideoUrl
              ? Math.max(2, Math.min(Number(seconds) || 5, 10))
              : Math.max(2, Math.min(Number(seconds) || 5, 15))
          parameters.prompt_extend = true
          parameters.watermark = false
          break
        case 'videoedit':
          {
            const media = []
            if (refVideoUrl) { media.push({ type: 'video', url: refVideoUrl }); hasMediaInput = true }
            if (imageUrl) { media.push({ type: 'reference_image', url: imageUrl }) }
            if (media.length > 0) input.media = media
          }
          // videoedit: duration 0 = use input video length; [2,10] = truncate
          { const ed = Number(seconds) || 0; parameters.duration = ed > 0 ? Math.max(2, Math.min(ed, 10)) : 0 }
          parameters.audio_setting = 'auto'
          break
        default: // universal (wan3.0 etc)
          if (imageUrl) { input.media = [{ type: 'first_frame', url: imageUrl }]; hasMediaInput = true }
          parameters.resolution = resDash
          parameters.ratio = aspectRatio
          parameters.duration = Math.max(2, Math.min(Number(seconds) || 5, 15))
          parameters.prompt_extend = true
          parameters.watermark = false
          break
      }
      // v2.11: extra_input/extra_parameters merge — LAST step after media assignment (shallow, parse JSON string)
      if (args.extra_input && typeof args.extra_input === 'string') {
        try { Object.assign(input, JSON.parse(args.extra_input)) } catch { /* invalid JSON, skip */ }
      }
      if (args.extra_parameters && typeof args.extra_parameters === 'string') {
        try { Object.assign(parameters, JSON.parse(args.extra_parameters)) } catch { /* invalid JSON, skip */ }
      }
      const body = { model: cfg.model, input, parameters }
      // v2.12: if any media URL is oss://, add the OssResourceResolve header
      if (refVideoUrl.startsWith('oss://') || (imageUrl && imageUrl.startsWith('oss://'))) {
        headers['X-DashScope-OssResourceResolve'] = 'enable'
      }
      const url = dashscopeVideoBase(cfg) + '/services/aigc/video-generation/video-synthesis'
      return { url, method: 'POST', headers, body, i2v: hasMediaInput }
    }
    case 'kling-video': {
      const [ak, sk] = String(cfg.apiKey || '').split('|')
      if (!ak || !sk) throw new Error('kling-video: apiKey 必须是 AccessKey|SecretKey 格式')
      headers.Authorization = 'Bearer ' + klingJwt(ak, sk)
      const path = image ? 'image2video' : 'text2video'
      const body = { model: cfg.model, prompt, duration: String(seconds), aspect_ratio: aspectRatio, mode: 'std' }
      if (image) body.image = image.kind === 'url' ? image.value : (image.kind === 'dataUrl' ? image.value : image.value)
      const url = base + '/v1/videos/' + path
      return { url, method: 'POST', headers, body, i2v: !!image }
    }
    case 'volc-video': {
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey
      const content = [{ type: 'text', text: prompt }]
      if (image) content.push({ type: 'image_url', image_url: { url: imageDataUrl }, role: 'first_frame' })
      const body = { model: cfg.model, content, resolution: res === '1080p' ? '1080p' : '720p', ratio: aspectRatio, duration: seconds }
      const url = base + '/api/v3/contents/generations/tasks'
      return { url, method: 'POST', headers, body, i2v: !!image }
    }
    case 'minimax-video': {
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey
      const body = { model: cfg.model, prompt, duration: seconds, resolution: res === '1080p' ? '1080P' : '720P' }
      // v2.11: fix minimax i2v — image was silently dropped; MiniMax native API uses first_frame_image
      if (image) body.first_frame_image = image.kind === 'url' ? image.value : imageDataUrl
      const url = base + '/v1/video_generation'
      return { url, method: 'POST', headers, body, i2v: !!image }
    }
    case 'async-task': {
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey
      const body = { model: cfg.model, prompt }
      if (image) body.image = image.kind === 'url' ? image.value : imageDataUrl
      const sp = String(cfg.submitPath || '/videos').trim()
      const url = base + (sp.startsWith('/') ? sp : '/' + sp)
      return { url, method: 'POST', headers, body, i2v: !!image }
    }
    default:
      throw new Error('generate_video: 未知协议 ' + protocol)
  }
}

// Poll URL for a protocol. `i2v` only matters for kling (image2video vs text2video).
function videoPollUrl(protocol, cfg, taskId, i2v) {
  const base = videoBase(cfg)
  switch (protocol) {
    case 'openai-videos': {
      const p = String(cfg.pollPath || '/videos').trim()
      return base + (p.startsWith('/') ? p : '/' + p) + '/' + encodeURIComponent(taskId)
    }
    case 'dashscope-video':
      return dashscopeVideoBase(cfg) + '/tasks/' + encodeURIComponent(taskId)
    case 'kling-video': {
      const kind = i2v ? 'image2video' : 'text2video'
      return base + '/v1/videos/' + kind + '/' + encodeURIComponent(taskId)
    }
    case 'volc-video':
      return base + '/api/v3/contents/generations/tasks/' + encodeURIComponent(taskId)
    case 'minimax-video':
      return base + '/v1/query/video_generation?task_id=' + encodeURIComponent(taskId)
    case 'async-task': {
      const p = String(cfg.pollPath || '').trim()
      if (!p) return base + '/' + encodeURIComponent(taskId)
      if (p.includes('{id}')) return base + (p.startsWith('/') ? p : '/' + p).replace('{id}', encodeURIComponent(taskId))
      return base + (p.startsWith('/') ? p : '/' + p) + '/' + encodeURIComponent(taskId)
    }
    default:
      return ''
  }
}

// Normalize a poll response body into {status, url?, fileId?, message?}.
// status: 'pending' | 'running' | 'done' | 'failed' | 'error'
function normalizeVideoStatus(protocol, cfg, body) {
  if (!body || typeof body !== 'object') return { status: 'error', message: '响应非 JSON 对象' }
  switch (protocol) {
    case 'openai-videos': {
      const st = String(body.status || '').toLowerCase()
      const isDone = st === 'completed' || st === 'succeeded' || (cfg.doneStatus && st === String(cfg.doneStatus).toLowerCase())
      if (isDone) {
        const url = pathGet(body, cfg.resultField || 'metadata.url') || body.url || (body.output && body.output.url) || ''
        // Agnes/Sora：轮询完成通常不含结果 URL，仅返回 video_id —— 由执行器走
        // /agnesapi?video_id= 解析（agnes 供应商）或 /content 端点（Sora 中转站）。
        return { status: 'done', url, videoId: body.video_id || '' }
      }
      if (/fail|error|cancelled|cancel/.test(st)) return { status: 'failed', message: st }
      return { status: /queued|pending/.test(st) ? 'pending' : 'running' }
    }
    case 'dashscope-video': {
      const out = body.output || {}
      const st = String(out.task_status || body.status || '').toUpperCase()
      if (st === 'SUCCEEDED') return { status: 'done', url: out.video_url || '' }
      if (st === 'FAILED' || st === 'CANCELED') return { status: 'failed', message: out.message || st }
      return { status: st === 'PENDING' ? 'pending' : 'running' }
    }
    case 'kling-video': {
      const d = body.data || {}
      const st = String(d.task_status || '').toLowerCase()
      if (st === 'succeed') {
        const vs = d.task_result && Array.isArray(d.task_result.videos) ? d.task_result.videos : []
        return { status: 'done', url: (vs[0] && vs[0].url) || '' }
      }
      if (st === 'failed') return { status: 'failed', message: String(d.task_status_msg || d.task_status || '') }
      return { status: st === 'submitted' ? 'pending' : 'running' }
    }
    case 'volc-video': {
      const st = String(body.status || '').toLowerCase()
      if (st === 'succeeded') {
        const cs = Array.isArray(body.content) ? body.content : []
        const vu = cs.find((c) => c && c.type === 'video_url') || {}
        return { status: 'done', url: (vu.video_url && vu.video_url.url) || '' }
      }
      if (st === 'failed' || st === 'cancelled') return { status: 'failed', message: String(body.error || '') }
      return { status: 'running' }
    }
    case 'minimax-video': {
      const st = String(body.status || '').toLowerCase()
      if (st === 'success') return { status: 'done', fileId: body.file_id || '' }
      if (st === 'failed') return { status: 'failed', message: String((body.base_resp && body.base_resp.status_msg) || '') }
      return { status: 'running' }
    }
    case 'async-task': {
      const st = String(body[cfg.statusField] || body.status || '').toLowerCase()
      if (cfg.doneStatus && st === String(cfg.doneStatus).toLowerCase()) {
        return { status: 'done', url: pathGet(body, cfg.resultField || '') || '' }
      }
      if (/fail|error|cancel/.test(st)) return { status: 'failed', message: st }
      return { status: /pending|queued/.test(st) ? 'pending' : 'running' }
    }
    default:
      return { status: 'running' }
  }
}

// Extract task id from a submit response (protocol-aware).
function extractVideoTaskId(protocol, cfg, body) {
  if (!body || typeof body !== 'object') return ''
  const b = body.data && typeof body.data === 'object' ? body.data : body
  const cands = []
  if (protocol === 'async-task' && cfg.taskIdField) cands.push(pathGet(body, cfg.taskIdField))
  if (protocol === 'dashscope-video') cands.push(body.output && body.output.task_id)
  cands.push(b.task_id, b.taskId, b.id, b.taskID)
  for (const c of cands) if (c && String(c).length > 0) return String(c)
  return ''
}

// One poll iteration: fetch + normalize. fetchImpl injectable for unit tests.
async function pollVideoOnce(protocol, cfg, taskId, i2v, fetchImpl) {
  const f = fetchImpl || httpJson
  const url = videoPollUrl(protocol, cfg, taskId, i2v)
  if (!url) return { status: 'error', message: '无法构造轮询 URL（protocol=' + protocol + '）' }
  const headers = { Accept: 'application/json' }
  if (protocol === 'kling-video') {
    const [ak, sk] = String(cfg.apiKey || '').split('|')
    if (ak && sk) headers.Authorization = 'Bearer ' + klingJwt(ak, sk)
  } else if (cfg.apiKey) {
    headers.Authorization = 'Bearer ' + cfg.apiKey
  }
  const res = await f(url, 'GET', headers, null, 60000)
  if (!res.ok || !res.body || typeof res.body !== 'object') {
    return { status: 'error', message: 'HTTP ' + res.status + ': ' + String(res.message || '').slice(0, 200) }
  }
  return normalizeVideoStatus(protocol, cfg, res.body)
}

// MiniMax: after success, resolve the download URL via /v1/files/retrieve.
async function minimaxResolveUrl(cfg, fileId, fetchImpl) {
  const f = fetchImpl || httpJson
  const base = videoBase(cfg)
  const url = base + '/v1/files/retrieve?file_id=' + encodeURIComponent(fileId) + '&purpose=video'
  const headers = { Accept: 'application/json', ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {}) }
  const r = await f(url, 'GET', headers, null, 60000)
  if (!r.ok || !r.body) return ''
  const fobj = r.body.file || {}
  return fobj.download_url || ''
}

let idCounter = 0
const genId = () => 'c_' + Date.now().toString(36) + '_' + (idCounter++).toString(36)

let presetIdCounter = 0
const genPresetId = () => 'p_' + Date.now().toString(36) + '_' + (presetIdCounter++).toString(36)

const newCard = (overrides) => ({
  id: genId(),
  name: 'VLM API',
  provider: 'custom',
  protocol: 'openai-completions',
  endpoint: '',
  apiKey: '',
  model: '',
  collapsed: false,
  enabled: true,
  // v2.12: per-card media modality switches default OFF
  video: false,
  audio: false,
  timeoutMs: 120000,
  // contextWindow/maxOutput 留空：UI 显示占位符，留空时运行时回退默认值（262144/32768）
  ...(overrides || {})
})

const defaultConfig = () => {
  const voicePresets = [{ id: genPresetId(), name: '默认', config: defaultVoiceConfig() }]
  const voicePresetsStt = [{ id: genPresetId(), name: '默认', config: defaultSttConfig() }]
  return {
    retryCount: 3,
    apis: [newCard()],
    // v2.15: modules default ON (tools are still gated by config completeness)
    voiceEnabled: true,
    ttsEnabled: true,
    sttEnabled: false,
    voiceConfig: defaultVoiceConfig(),
    voicePresets,
    activeVoicePreset: voicePresets[0].id,
    voiceConfigStt: defaultSttConfig(),
    voicePresetsStt,
    activeVoicePresetStt: voicePresetsStt[0].id,
    voiceLibrary: []
  }
}

// v1.9: mirror model config — controls twin routes in /model picker.
// autoVisionEnabled: register the single `auto-vision` twin (v1.8 behavior).
// mirrorAllEnabled: register `<provider>-omni-workstation` per live provider (v1.7
// behavior; masks the mappings list since per-provider twins already cover
// every model). mappings: custom per-model twins that delegate to a specific
// originalProvider/originalModel, each with an optional mirrorName (default
// `<originalModel>-vision`).
const defaultMirrorConfig = () => ({
  autoVisionEnabled: false,  // v2.15: default OFF (user can turn the auto-vision route on)
  mirrorAllEnabled: false,
  mappings: []
})

function normalizeMirrorConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const mappings = Array.isArray(src.mappings) ? src.mappings
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      id: typeof m.id === 'string' && m.id.length > 0 ? m.id : genId(),
      originalProvider: typeof m.originalProvider === 'string' ? m.originalProvider : '',
      originalModel: typeof m.originalModel === 'string' ? m.originalModel : '',
      mirrorName: typeof m.mirrorName === 'string' ? m.mirrorName.trim() : ''
    })) : []
  return {
    autoVisionEnabled: src.autoVisionEnabled === true,
    mirrorAllEnabled: src.mirrorAllEnabled === true,
    mappings
  }
}

const maskedMirror = (c) => ({
  autoVisionEnabled: c.autoVisionEnabled === true,
  mirrorAllEnabled: c.mirrorAllEnabled === true,
  mappings: (c.mappings || []).map((m) => ({
    id: m.id,
    originalProvider: m.originalProvider,
    originalModel: m.originalModel,
    mirrorName: m.mirrorName
  }))
})

// Sanitize a mirror name into a route id safe for registerAdapter. Prefix
// `omni-workstation-m-` avoids collision with real provider routes and is filtered by
// the agent/request + syncTwins self-recursion guards.
const mirrorRouteId = (mirrorName) => {
  const base = String(mirrorName || '').replace(/[^a-zA-Z0-9_-]/g, '-')
  return 'omni-workstation-m-' + (base.length > 0 ? base : 'mirror')
}
// Default display name when mirrorName is empty: `<originalModel>-vision`.
const mirrorDisplayName = (mapping) => {
  const name = String(mapping.mirrorName || '').trim()
  return name.length > 0 ? name : String(mapping.originalModel) + '-vision'
}

function normalizeConfig(raw) {
  const fallback = defaultConfig()
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const retryRaw = Number(src.retryCount)
  const retryCount = Number.isFinite(retryRaw) && retryRaw > 0 ? Math.min(Math.floor(retryRaw), 20) : fallback.retryCount
  const vlmEnabled = src.vlmEnabled !== false
  // v2.15: modules default ON; tools are gated on config completeness, not the switch alone.
  const imggenEnabled = src.imggenEnabled !== false
  const videoEnabled = src.videoEnabled !== false
  // v2.11.1: configurable card/tool hard limit (max 10) + slash-command builder switch
  const videoCardLimit = clampVideoCardLimit(src.videoCardLimit)
  const videoBuilderEnabled = src.videoBuilderEnabled !== false
  // v2.11: videoCards[] replaces videoConfig/videoPresets/activeVideoPreset
  // v2.12: 共享预设池 videoPresets —— 所有视频卡片共用同一套预设快照，
  //        任意卡片保存/读取/修改的预设对其他卡片均可见可用；卡片仅保留 activePreset 引用。
  let videoPresets = []
  if (Array.isArray(src.videoPresets) && src.videoPresets.length > 0) {
    videoPresets = src.videoPresets
      .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
      .map((p) => ({
        id: typeof p.id === 'string' && p.id.length > 0 ? p.id : genPresetId(),
        name: typeof p.name === 'string' && p.name.length > 0 ? String(p.name).slice(0, 60) : '默认',
        config: normalizeVideoConfig(p.config)
      }))
  }
  if (videoPresets.length === 0 && Array.isArray(src.videoCards)) {
    // 首次升级：把各卡片独立 presets 聚合为共享池（按 id 去重）
    const byId = new Map()
    for (const c of src.videoCards) {
      if (c && Array.isArray(c.presets)) for (const p of c.presets) {
        if (p && typeof p === 'object' && !Array.isArray(p) && !byId.has(p.id)) {
          byId.set(p.id, {
            id: typeof p.id === 'string' && p.id.length > 0 ? p.id : genPresetId(),
            name: typeof p.name === 'string' && p.name.length > 0 ? String(p.name).slice(0, 60) : '默认',
            config: normalizeVideoConfig(p.config)
          })
        }
      }
    }
    videoPresets = Array.from(byId.values())
  }
  if (videoPresets.length === 0) {
    // legacy videoPresets 已在上一个分支处理；全新安装兜底
    const dc = normalizeVideoConfig(src.videoConfig || defaultVideoConfig())
    videoPresets = [{ id: genPresetId(), name: '默认', config: dc }]
  }
  // v2.12.2: 自定义类型快照 = {name, toolName, description}（旧字符串条目迁移为仅名称；按名去重）
  const videoCustomTypes = Array.isArray(src.videoCustomTypes)
    ? (() => {
        const out = []
        const seen = new Set()
        for (const raw of src.videoCustomTypes) {
          let entry = null
          if (typeof raw === 'string' && raw.trim().length > 0) {
            entry = { name: raw.trim().slice(0, 30), toolName: '', description: '' }
          } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.name === 'string' && raw.name.trim().length > 0) {
            entry = { name: raw.name.trim().slice(0, 30), toolName: String(raw.toolName || '').trim().slice(0, 60), description: String(raw.description || '').slice(0, 300) }
          }
          if (entry && !seen.has(entry.name)) { seen.add(entry.name); out.push(entry) }
        }
        return out
      })()
    : []

  let videoCards = []
  if (Array.isArray(src.videoCards) && src.videoCards.length > 0) {
    videoCards = src.videoCards
      .filter((c) => c && typeof c === 'object' && !Array.isArray(c))
      .map((c) => {
        // v2.12.1: type 允许为空（不属于任何类型预设）；仅内置默认卡为 'general'
        const type = typeof c.type === 'string' && c.type.trim().length > 0 ? c.type.trim() : ''
        // v2.11.1: AI cards keep their authored toolName; user cards still
        // derive toolName from type for non-general types (legacy behavior).
        const source = c.source === 'ai' ? 'ai' : 'user'
        let toolName = typeof c.toolName === 'string' && c.toolName.trim().length > 0 ? c.toolName.trim() : 'generate_video'
        if (source !== 'ai' && type && type !== 'general') {
          toolName = 'generate_video_' + (type.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'custom')
        }
        const desc = typeof c.description === 'string' ? c.description : ''
        const activePreset = typeof c.activePreset === 'string' && c.activePreset.length > 0 && videoPresets.some((p) => p.id === c.activePreset) ? c.activePreset : videoPresets[0].id
        const activePresetObj = videoPresets.find((p) => p.id === activePreset) || videoPresets[0]
        const cardConfig = normalizeVideoConfig(c.config || activePresetObj.config)
        return {
          id: typeof c.id === 'string' && c.id.length > 0 ? c.id : genId(),
          name: typeof c.name === 'string' && c.name.trim().length > 0 ? String(c.name).trim().slice(0, 60) : '视频模型',
          type,
          toolName,
          description: desc,
          enabled: c.enabled !== false,
          collapsed: c.collapsed === true,
          source,
          config: cardConfig,
          activePreset
        }
      })
  }
  if (videoCards.length === 0) {
    // 共享池已确保非空（videoPresets[0]）；用其创建首张卡片
    const activePreset = videoPresets[0]
    videoCards = [{
      id: genId(),
      name: '视频模型',
      type: 'general',
      toolName: 'generate_video',
      description: '',
      enabled: true,
      collapsed: false,
      config: normalizeVideoConfig(activePreset.config),
      activePreset: activePreset.id
    }]
  }
  const rawToggles = src.visionToolToggles && typeof src.visionToolToggles === 'object' && !Array.isArray(src.visionToolToggles) ? src.visionToolToggles : {}
  const visionToolToggles = {}
  for (const name of VISION_TOOL_NAMES) { visionToolToggles[name] = rawToggles[name] !== false }
  const visionToolsEnabled = src.visionToolsEnabled !== false
  let apis
  if (Array.isArray(src.apis)) {
    apis = src.apis.map((a) => {
      if (!a || typeof a !== 'object') return newCard()
      const provider = PROVIDER_IDS.includes(a.provider) ? a.provider : 'custom'
      const protocol = PROTOCOLS.includes(a.protocol) ? a.protocol : 'openai-completions'
      return {
        id: typeof a.id === 'string' && a.id.length > 0 ? a.id : genId(),
        name: typeof a.name === 'string' && a.name.length > 0 ? String(a.name).slice(0, 60) : 'VLM API',
        provider,
        protocol,
        endpoint: typeof a.endpoint === 'string' ? a.endpoint : '',
        apiKey: typeof a.apiKey === 'string' ? a.apiKey : '',
        model: typeof a.model === 'string' ? a.model : '',
        collapsed: a.collapsed === true,
        enabled: a.enabled !== false,
        // v2.12: per-card media modality switches (default OFF); normalize is the
        // choke point every write path returns through — dropped here = silently reverted
        video: a.video === true,
        audio: a.audio === true,
        timeoutMs: clampTimeout(a.timeoutMs),
        contextWindow: Number.isFinite(Number(a.contextWindow)) && Number(a.contextWindow) > 0 ? Math.floor(Number(a.contextWindow)) : null,
        maxOutput: Number.isFinite(Number(a.maxOutput)) && Number(a.maxOutput) > 0 ? Math.floor(Number(a.maxOutput)) : null
      }
    })
  } else {
    // 旧 primary/backup 结构不再迁移：清空重置为默认单卡
    apis = fallback.apis
  }
  // 允许 apis 为空数组（批量删除全部 → 真正空列表，UI 已有 noCards 分支）
  const imggenConfig = normalizeImggenConfig(src.imggenConfig)
  const fbSrc = src.fallbackConfig && typeof src.fallbackConfig === 'object' && !Array.isArray(src.fallbackConfig) ? src.fallbackConfig : {}
  const fbProvider = Object.keys(FALLBACK_PROVIDERS).includes(fbSrc.provider) ? fbSrc.provider : 'ovhcloud'
  const fbProviderChanged = fbSrc.provider !== fbProvider
  const fallbackConfig = {
    provider: fbProvider,
    models: (Array.isArray(fbSrc.models) && !fbProviderChanged) ? fbSrc.models.filter(m => typeof m === 'string' && m.length > 0) : [...OVHCLOUD_DEFAULT_MODELS],
    timeoutMs: clampTimeout(fbSrc.timeoutMs, 120000),
    enabled: fbSrc.enabled !== false
  }
  const globalConfig = src.globalConfig && typeof src.globalConfig === 'object' && !Array.isArray(src.globalConfig) ? {
    backoffBase: Number.isFinite(Number(src.globalConfig.backoffBase)) && Number(src.globalConfig.backoffBase) > 0 ? Math.floor(Number(src.globalConfig.backoffBase)) : 800,
    backoffMax: Number.isFinite(Number(src.globalConfig.backoffMax)) && Number(src.globalConfig.backoffMax) > 0 ? Math.floor(Number(src.globalConfig.backoffMax)) : 5000,
    backoff429Base: Number.isFinite(Number(src.globalConfig.backoff429Base)) && Number(src.globalConfig.backoff429Base) > 0 ? Math.floor(Number(src.globalConfig.backoff429Base)) : 2000,
    backoff429Max: Number.isFinite(Number(src.globalConfig.backoff429Max)) && Number(src.globalConfig.backoff429Max) > 0 ? Math.floor(Number(src.globalConfig.backoff429Max)) : 10000,
    retryStatusCodes: typeof src.globalConfig.retryStatusCodes === 'string' && src.globalConfig.retryStatusCodes.length > 0 ? src.globalConfig.retryStatusCodes : '402,408,429,500,502,503,504,NET',
    // Default OFF: only inject when the user explicitly enables it.
    verifyReminder: src.globalConfig.verifyReminder === true,
    dynamicMultimodalAdapt: src.globalConfig.dynamicMultimodalAdapt !== false,
    // v2.20: analyze_image gate ON by default; only an explicit false turns it off.
    nativeVisionGate: src.globalConfig.nativeVisionGate !== false,
    prompts: normalizePrompts(src.globalConfig.prompts),
    // v2.18: hard cap for multi-image calls (1..20, default 6).
    analyzeImageMaxCount: clampAnalyzeImageMaxCount(src.globalConfig.analyzeImageMaxCount),
    // v2.22: vision-analysis-for-review add-on; only an explicit true turns it on.
    visionReview: src.globalConfig.visionReview === true,
    // v2.12: client-side media preview caps (px), clamped 64-2000.
    showImageMaxHeight: clampMaxHeight(src.globalConfig.showImageMaxHeight, 420),
    showVideoMaxHeight: clampMaxHeight(src.globalConfig.showVideoMaxHeight, 360)
  } : defaultGlobalConfig()
 const mirrorConfig = normalizeMirrorConfig(src.mirrorConfig)
  // ---- imggen presets (v2.1): preset is source of truth; imggenConfig = active preset's config ----
  let imggenPresets = []
  if (Array.isArray(src.imggenPresets)) {
    imggenPresets = src.imggenPresets
      .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
      .map((p) => ({
        id: typeof p.id === 'string' && p.id.length > 0 ? p.id : genPresetId(),
        name: typeof p.name === 'string' && p.name.length > 0 ? String(p.name).slice(0, 60) : '默认',
        config: normalizeImggenConfig(p.config)
      }))
  }
  if (imggenPresets.length === 0) {
    // 无预设 → 从 imggenConfig 创建 '默认' 预设（含清空所有预设后自动重建）
    imggenPresets = [{ id: genPresetId(), name: '默认', config: normalizeImggenConfig(src.imggenConfig) }]
  }
  let activeImggenPreset = typeof src.activeImggenPreset === 'string' && src.activeImggenPreset.length > 0 && imggenPresets.some((p) => p.id === src.activeImggenPreset) ? src.activeImggenPreset : imggenPresets[0].id
  // v2.11: runtime imggenConfig is the source of truth (NOT derived from active preset) — presets are manual snapshots
  const runtimeImggenConfig = normalizeImggenConfig(src.imggenConfig)
  // ---- comfy workflows (top-level, independent of imggenConfig/presets) ----
  let comfyWorkflows = []
  if (Array.isArray(src.comfyWorkflows)) {
    comfyWorkflows = src.comfyWorkflows
      .filter((w) => w && typeof w === 'object')
      .map((w) => ({
        id: typeof w.id === 'string' ? w.id : 'wf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        name: typeof w.name === 'string' ? w.name : '工作流',
        workflow: typeof w.workflow === 'string' ? w.workflow : '',
        uiWorkflow: typeof w.uiWorkflow === 'string' ? w.uiWorkflow : '',
        mapping: w.mapping && typeof w.mapping === 'object' ? w.mapping : null,
        customMappings: Array.isArray(w.customMappings) ? w.customMappings.map((cm) => ({
          id: typeof cm.id === 'string' ? cm.id : 'cm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
          label: typeof cm.label === 'string' ? cm.label : '',
          nodeId: typeof cm.nodeId === 'string' ? cm.nodeId : '',
          field: typeof cm.field === 'string' ? cm.field : '',
          description: typeof cm.description === 'string' ? cm.description : '',
          valueType: typeof cm.valueType === 'string' ? cm.valueType : 'auto',
          value: cm.value !== undefined ? cm.value : '',
          options: Array.isArray(cm.options) ? cm.options.filter((o) => typeof o === 'string') : []
        })) : [],
        steps: w.steps === '' || w.steps == null ? '' : Number(w.steps),
        cfg: w.cfg === '' || w.cfg == null ? '' : Number(w.cfg),
        scheduler: typeof w.scheduler === 'string' ? w.scheduler : '',
        seed: w.seed === '' || w.seed == null ? '' : Number(w.seed)
      }))
  }
  // Migration: legacy single comfyWorkflow/comfyMapping → first list entry (idempotent)
  if (comfyWorkflows.length === 0 && src.imggenConfig && typeof src.imggenConfig.comfyWorkflow === 'string' && src.imggenConfig.comfyWorkflow.trim() !== '') {
    try {
      const parsed = JSON.parse(src.imggenConfig.comfyWorkflow)
      const wfId = 'wf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5)
      comfyWorkflows.push({
        id: wfId,
        name: '导入的工作流',
        workflow: JSON.stringify(parsed),
        mapping: src.imggenConfig.comfyMapping || null,
        steps: '',
        cfg: '',
        scheduler: '',
        seed: ''
      })
    } catch (e) { /* invalid JSON → skip migration silently */ }
  }
  const activeComfyWorkflow = typeof src.activeComfyWorkflow === 'string' && comfyWorkflows.some((w) => w.id === src.activeComfyWorkflow) ? src.activeComfyWorkflow : (comfyWorkflows.length > 0 ? comfyWorkflows[0].id : '')
  // ---- voice module (v2.8.1): preset is source of truth; voiceConfig = active preset's config ----
  const voiceEnabled = src.voiceEnabled !== false
  const ttsEnabled = src.ttsEnabled !== false
  // D1: STT stays default OFF (the default keyless local FunASR would be a dead endpoint)
  const sttEnabled = src.sttEnabled === true
  const voiceConfigRaw = normalizeVoiceConfig(src.voiceConfig)
  let voicePresets = []
  if (Array.isArray(src.voicePresets)) {
    voicePresets = src.voicePresets
      .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
      .map((p) => ({
        id: typeof p.id === 'string' && p.id.length > 0 ? p.id : genPresetId(),
        name: typeof p.name === 'string' && p.name.length > 0 ? String(p.name).slice(0, 60) : '默认',
        config: normalizeVoiceConfig(p.config)
      }))
  }
  if (voicePresets.length === 0) {
    // 无预设 → 从 voiceConfig 创建 '默认' 预设（含清空所有预设后自动重建）
    voicePresets = [{ id: genPresetId(), name: '默认', config: voiceConfigRaw }]
  }
  let activeVoicePreset = typeof src.activeVoicePreset === 'string' && src.activeVoicePreset.length > 0 && voicePresets.some((p) => p.id === src.activeVoicePreset) ? src.activeVoicePreset : voicePresets[0].id
  // v2.11: runtime voiceConfig is the source of truth (NOT derived from active preset) — presets are manual snapshots
  const voiceConfig = normalizeVoiceConfig(src.voiceConfig)
  // ---- voice STT namespace (v2.9.1): placeholders; independent presets from TTS ----
  const voiceConfigSttRaw = normalizeSttConfig(src.voiceConfigStt)
  let voicePresetsStt = []
  if (Array.isArray(src.voicePresetsStt)) {
    voicePresetsStt = src.voicePresetsStt
      .filter((p) => p && typeof p === 'object' && !Array.isArray(p))
      .map((p) => ({
        id: typeof p.id === 'string' && p.id.length > 0 ? p.id : genPresetId(),
        name: typeof p.name === 'string' && p.name.length > 0 ? String(p.name).slice(0, 60) : '默认',
        config: normalizeSttConfig(p.config)
      }))
  }
  if (voicePresetsStt.length === 0) {
    voicePresetsStt = [{ id: genPresetId(), name: '默认', config: voiceConfigSttRaw }]
  }
  let activeVoicePresetStt = typeof src.activeVoicePresetStt === 'string' && src.activeVoicePresetStt.length > 0 && voicePresetsStt.some((p) => p.id === src.activeVoicePresetStt) ? src.activeVoicePresetStt : voicePresetsStt[0].id
  // v2.11: runtime voiceConfigStt is the source of truth (NOT derived from active preset)
  const voiceConfigStt = normalizeSttConfig(src.voiceConfigStt)
  const voiceLibrary = Array.isArray(src.voiceLibrary) ? src.voiceLibrary
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      id: typeof e.id === 'string' ? e.id : 'vl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
      name: typeof e.name === 'string' ? e.name : '未命名',
      path: typeof e.path === 'string' ? e.path : (typeof e.samplePath === 'string' ? e.samplePath : ''),
      ext: typeof e.ext === 'string' ? e.ext : '',
      size: typeof e.size === 'number' ? e.size : 0,
      mime: typeof e.mime === 'string' ? e.mime : '',
      createdAt: typeof e.createdAt === 'number' ? e.createdAt : Date.now()
    })) : []
  // v2.9.9: doubao clone presets (shared across voice config presets)
  let doubaoClonePresets = Array.isArray(src.doubaoClonePresets) && src.doubaoClonePresets.length > 0
    ? src.doubaoClonePresets.filter((p) => p && typeof p === 'object').map((p) => ({
        id: typeof p.id === 'string' ? p.id : 'dcp_' + Date.now().toString(36),
        name: typeof p.name === 'string' ? p.name : '未命名',
        speakerId: typeof p.speakerId === 'string' ? p.speakerId : '',
        refAudioPath: typeof p.refAudioPath === 'string' ? p.refAudioPath : '',
        cloneModel: typeof p.cloneModel === 'string' ? p.cloneModel : 'seed-icl-2.0',
        appId: typeof p.appId === 'string' ? p.appId : '',
        accessToken: typeof p.accessToken === 'string' ? p.accessToken : '',
        apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
        apiVersion: typeof p.apiVersion === 'string' ? p.apiVersion : 'v1'
      }))
    : [{ id: 'dcp_' + Date.now().toString(36), name: '默认', speakerId: '', refAudioPath: '', cloneModel: 'seed-icl-2.0', appId: '', accessToken: '', apiKey: '', apiVersion: 'v1' }]
  let activeDoubaoClonePreset = typeof src.activeDoubaoClonePreset === 'string' && doubaoClonePresets.some((p) => p.id === src.activeDoubaoClonePreset) ? src.activeDoubaoClonePreset : doubaoClonePresets[0].id
  // v2.17: `meta` only carries the version-regression marker (see versionGuard).
  const metaSrc = src.meta && typeof src.meta === 'object' && !Array.isArray(src.meta) ? src.meta : {}
  const meta = { lastKnownVersion: typeof metaSrc.lastKnownVersion === 'string' ? metaSrc.lastKnownVersion : '' }
  return { retryCount, vlmEnabled, imggenEnabled, videoEnabled, videoCardLimit, videoBuilderEnabled, videoCards, videoPresets, videoCustomTypes, voiceEnabled, ttsEnabled, sttEnabled, voiceConfig, voicePresets, activeVoicePreset, voiceConfigStt, voicePresetsStt, activeVoicePresetStt, voiceLibrary, doubaoClonePresets, activeDoubaoClonePreset, visionToolsEnabled, visionToolToggles, mirrorConfig, apis, imggenConfig: runtimeImggenConfig, imggenPresets, activeImggenPreset, fallbackConfig, globalConfig, comfyWorkflows, activeComfyWorkflow, meta }
}

const masked = (cfg) => ({
  retryCount: cfg.retryCount,
  vlmEnabled: cfg.vlmEnabled !== false,
  imggenEnabled: cfg.imggenEnabled !== false,
  videoEnabled: cfg.videoEnabled !== false,
  videoCardLimit: clampVideoCardLimit(cfg.videoCardLimit),
  videoBuilderEnabled: cfg.videoBuilderEnabled !== false,
  // v2.12: 共享预设池 videoPresets（跨卡片共用）；对旧数据做聚合 fallback
  videoPresets: (Array.isArray(cfg.videoPresets) && cfg.videoPresets.length > 0 ? cfg.videoPresets : (() => {
    const byId = new Map()
    for (const c of (cfg.videoCards || [])) { if (c && Array.isArray(c.presets)) for (const p of c.presets) { if (p && typeof p === 'object' && !Array.isArray(p) && !byId.has(p.id)) byId.set(p.id, { id: p.id, name: p.name, config: p.config }) } }
    return Array.from(byId.values())
  })()).map((p) => ({ id: p.id, name: p.name, config: maskedVideo(p.config || defaultVideoConfig()) })),
  videoCustomTypes: Array.isArray(cfg.videoCustomTypes) ? cfg.videoCustomTypes : [],
  videoCards: (Array.isArray(cfg.videoCards) ? cfg.videoCards : []).map((c) => ({
    id: c.id, name: c.name, type: c.type, toolName: c.toolName, description: c.description,
    enabled: c.enabled !== false, collapsed: c.collapsed === true,
    source: c.source === 'ai' ? 'ai' : 'user',
    config: maskedVideo(c.config || defaultVideoConfig()),
    activePreset: c.activePreset || (Array.isArray(cfg.videoPresets) && cfg.videoPresets.length > 0 ? cfg.videoPresets[0].id : (Array.isArray(c.presets) && c.presets.length > 0 ? c.presets[0].id : ''))
  })),
  voiceEnabled: cfg.voiceEnabled !== false,
  ttsEnabled: cfg.ttsEnabled !== false,
  sttEnabled: cfg.sttEnabled === true,
  voiceConfig: maskedVoice(cfg.voiceConfig || defaultVoiceConfig()),
  voicePresets: (Array.isArray(cfg.voicePresets) ? cfg.voicePresets : []).map((p) => ({ id: p.id, name: p.name, config: maskedVoice(p.config || defaultVoiceConfig()) })),
  activeVoicePreset: cfg.activeVoicePreset || (Array.isArray(cfg.voicePresets) && cfg.voicePresets.length > 0 ? cfg.voicePresets[0].id : ''),
  voiceConfigStt: maskedStt(cfg.voiceConfigStt || defaultSttConfig()),
  voicePresetsStt: (Array.isArray(cfg.voicePresetsStt) ? cfg.voicePresetsStt : []).map((p) => ({ id: p.id, name: p.name, config: maskedStt(p.config || defaultSttConfig()) })),
  activeVoicePresetStt: cfg.activeVoicePresetStt || (Array.isArray(cfg.voicePresetsStt) && cfg.voicePresetsStt.length > 0 ? cfg.voicePresetsStt[0].id : ''),
  voiceLibrary: cfg.voiceLibrary || [],
  doubaoClonePresets: Array.isArray(cfg.doubaoClonePresets) ? cfg.doubaoClonePresets : [],
  activeDoubaoClonePreset: cfg.activeDoubaoClonePreset || (Array.isArray(cfg.doubaoClonePresets) && cfg.doubaoClonePresets.length > 0 ? cfg.doubaoClonePresets[0].id : ''),
  visionToolsEnabled: cfg.visionToolsEnabled !== false,
    visionToolToggles: cfg.visionToolToggles || {},
  mirrorConfig: maskedMirror(cfg.mirrorConfig || defaultMirrorConfig()),
  imggenConfig: maskedImggen(cfg.imggenConfig || defaultImggenConfig()),
  comfyWorkflows: cfg.comfyWorkflows || [],
  activeComfyWorkflow: cfg.activeComfyWorkflow || '',
  imggenPresets: (Array.isArray(cfg.imggenPresets) ? cfg.imggenPresets : []).map((p) => ({ id: p.id, name: p.name, config: maskedImggen(p.config || defaultImggenConfig()) })),
  activeImggenPreset: cfg.activeImggenPreset || (Array.isArray(cfg.imggenPresets) && cfg.imggenPresets.length > 0 ? cfg.imggenPresets[0].id : ''),
  fallbackConfig: cfg.fallbackConfig ? { provider: cfg.fallbackConfig.provider, models: cfg.fallbackConfig.models, timeoutMs: cfg.fallbackConfig.timeoutMs, enabled: cfg.fallbackConfig.enabled !== false } : null,
  globalConfig: cfg.globalConfig ? Object.assign({}, cfg.globalConfig) : defaultGlobalConfig(),
  apis: cfg.apis.map((a) => ({
    id: a.id,
    name: a.name,
    provider: a.provider,
    protocol: a.protocol,
    endpoint: a.endpoint,
    model: a.model,
    collapsed: a.collapsed,
    enabled: a.enabled !== false,
    video: a.video === true,
    audio: a.audio === true,
    timeoutMs: a.timeoutMs,
    contextWindow: a.contextWindow,
    maxOutput: a.maxOutput,
    apiKeySet: a.apiKey !== ''
  }))
})

function isCardValid(c) {
  if (!c) return false
  if (c.enabled === false) return false // v2.12: disabled card excluded from failover
  const meta = PROVIDERS[c.provider]
  // 固定供应商的 endpoint 始终是内置的（非空），不看存储值
  const endpoint = (meta && meta.fixedUrl) ? meta.endpoint : c.endpoint
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false
  if (typeof c.model !== 'string' || c.model.trim() === '') return false
  if (meta && !meta.keyRequired) return true // 仅 Ollama 等免 Key 供应商
  return typeof c.apiKey === 'string' && c.apiKey !== ''
}

const validCards = (cfg) => (cfg && Array.isArray(cfg.apis) ? cfg.apis : []).filter(isCardValid)

// ---------- v2.15: single source of truth for module gating ----------
// Every tool registration / visibility flag / log summary / prompt branch uses
// these instead of re-deriving the predicate. Modules default ON, but a module
// is "live" only when its configuration is actually usable.
const toolkitLocalToolNames = new Set(['ocr_image', 'detect_elements'])

/** At least one fully configured user VLM card. */
const hasVlmCards = (cfg) => validCards(cfg).length > 0

/** VLM channel available: a valid card OR the built-in fallback model list (D2). */
const hasVlmChannel = (cfg) => hasVlmCards(cfg) || fallbackHasModels(cfg)

/** analyze_image is live: switch on + some VLM channel (cards or fallback). */
const isVlmLive = (cfg) => !!cfg && cfg.vlmEnabled !== false && hasVlmChannel(cfg)

/** generate_image is live: switch on + endpoint/model/key complete. */
const isImggenLive = (cfg) => !!cfg && cfg.imggenEnabled !== false && isImggenConfigValid(cfg.imggenConfig)

/** Video cards that would actually register a tool (enabled + config complete). */
const videoLiveCards = (cfg) => (Array.isArray(cfg && cfg.videoCards) ? cfg.videoCards : [])
  .filter((c) => c && c.enabled !== false && isVideoConfigValid(c.config))

/** generate_video (per-card tools) is live: switch on + at least one live card. */
const isVideoLive = (cfg) => !!cfg && cfg.videoEnabled !== false && videoLiveCards(cfg).length > 0

/** speak / clone_voice are live: voice switch + TTS sub-switch + complete config. */
const isVoiceLive = (cfg) => !!cfg && cfg.voiceEnabled !== false && cfg.ttsEnabled !== false && isVoiceConfigValid(cfg.voiceConfig)

/** transcribe is live: voice switch + STT sub-switch + complete config. */
const isSttLive = (cfg) => !!cfg && cfg.voiceEnabled !== false && cfg.sttEnabled === true && isSttConfigValid(cfg.voiceConfigStt)

/** analyze_media is live: a card carries video (protocol-capable) or audio (unless STT owns audio). */
const isMediaLive = (cfg) => {
  const cards = validCards(cfg)
  const video = cards.some((c) => c.video === true && protocolMediaSupported(effectiveCard(c)))
  const audio = cards.some((c) => c.audio === true && protocolMediaSupported(effectiveCard(c)))
  return video || (audio && !isSttLive(cfg))
}

/** Tools the vision toolkit will actually register (ocr/detect need a VLM channel). */
const toolkitToolNames = (cfg) => {
  if (!cfg || cfg.visionToolsEnabled === false) return []
  return VISION_TOOL_NAMES.filter((n) =>
    (cfg.visionToolToggles || {})[n] !== false &&
    (!toolkitLocalToolNames.has(n) || hasVlmChannel(cfg)))
}

// v2.17: the model-facing instruction block. Only live modules contribute, so a
// module that is switched off costs zero tokens. Returns '' when nothing is
// live (the section then disappears entirely).
/** v2.18: `{{max}}` inside any prompt text resolves to the live image cap. */
function applyPromptVars(text, gc) {
  if (typeof text !== 'string' || text.length === 0) return text
  if (text.indexOf('{{') < 0) return text
  const max = clampAnalyzeImageMaxCount(gc && gc.analyzeImageMaxCount)
  return text.replace(/\{\{\s*max\s*\}\}/g, String(max))
}

function buildPromptText(cfg) {
  if (!cfg) return ''
  const gc = cfg.globalConfig || defaultGlobalConfig()
  const parts = []
  const add = (key, label, live) => {
    if (!live) return
    let text = applyPromptVars(promptTextFor(gc, key), gc)
    // v2.22: review mode appends a fixed native-vision branch to the VLM block
    // (same treatment as the image-cap line: user overrides cannot drop it).
    if (key === 'vlm' && gc.visionReview === true) {
      text = text ? text + '\n' + VISION_REVIEW_PROMPT : VISION_REVIEW_PROMPT
    }
    if (text) parts.push('【' + label + '】' + text)
  }
  add('vlm', '图片', isVlmLive(cfg))
  // v2.19: the hard cap is a program fact, not a policy suggestion. Append it
  // outside the editable prompt so a custom vlm text cannot drop the number
  // (the AI previously guessed "1" and split every call).
  if (isVlmLive(cfg)) {
    const max = clampAnalyzeImageMaxCount(gc.analyzeImageMaxCount)
    parts.push('【图片上限】单次 analyze_image 最多 ' + max + ' 张（程序硬上限，超过直接拒绝）。需要对照多张图时一次传完，不要默认一次一张。')
  }
  add('toolkit', '视觉工具箱', toolkitToolNames(cfg).length > 0)
  add('imggen', '生图', isImggenLive(cfg))
  add('video', '视频', isVideoLive(cfg))
  add('voice', '语音', isVoiceLive(cfg) || isSttLive(cfg))
  return parts.join('\n')
}

/**
 * v2.19: per-turn native-vision statement. Model-facing only — no plugin
 * internals. `accepts` MUST come from the resolved model's inputModalities;
 * null/unknown means "say nothing", so a text-only route is never told it can
 * see. `adaptive` off means the plugin forces the analyze_image path, so no
 * capability claim is appropriate either. `gate` only adds the denial note.
 */
function buildVisionCapabilityText({ accepts, adaptive, gate } = {}) {
  if (adaptive !== true) return ''
  if (accepts === true) {
    const base = '【你的视觉能力】当前模型本身支持图片输入：用户上传的图片、read_image 返回的图片，你都能直接看到。看图片时先用你自己的视觉；只有需要像素级细节、精确色值/坐标、图内文字、UI 布局分析时，才用 analyze_image 辅助。如果你实际看不到图片内容（没有收到图像），不要假装看过，直接用 analyze_image。若历史消息里出现过「无法直接查看图片」「改用 analyze_image」之类的提示，那是针对当时某次调用的（例如把非图片文件当图片读取），不代表你没有视觉能力，不要因此放弃自己看图。'
    return gate === true
      ? base + '\n当前已启用原生视觉优先：直接调用 analyze_image 会被程序拦截；确实看不到图片，或审查/复查等特殊场景需要用 analyze_image 时，传 native_vision_failed: true 重试。'
      : base
  }
  if (accepts === false) {
    return '【你的视觉能力】当前模型不能直接看图：绝对不要调用 read_image（会被拒绝，部分上游还会导致本次请求直接中断）；需要看图时直接用 analyze_image（传 image_path / attachment_id），不要假装看过图片。'
  }
  return ''
}

/** The analyze_image hard gate is armed only with gate ON + adapt ON. */
const nativeVisionGateArmed = (cfg) => {
  if (!cfg) return false
  const gc = cfg.globalConfig || defaultGlobalConfig()
  return gc.nativeVisionGate === true && gc.dynamicMultimodalAdapt !== false
}

// For fixed providers, endpoint & protocol are baked in — use them at request
// time instead of the stored values (which may be stale from a prior custom
// config). The stored values are preserved so switching back to custom restores
// the original endpoint.
function effectiveCard(c) {
  const meta = PROVIDERS[c.provider]
  if (meta && meta.fixedUrl) return Object.assign({}, c, { endpoint: meta.endpoint, protocol: meta.protocol })
  return c
}

// v2.14: config path resolution lives in lib/config-path.js. Order, highest
// first: $DSH_OMNI_WORKSTATION_CONFIG_DIR (tests / advanced override) →
// <dshHome>/omni-vision.json (recommended; $DSH_HOME or ~/.dsh) →
// <pluginDir>/omni-vision.json (legacy v2.5–v2.13 install-dir location) →
// create at <dshHome>. Resolved on every read, so a file the user creates,
// moves or deletes while the plugin runs is picked up without a restart.
// Plugin dir is derived from import.meta.url — installed copy
// ~/.dsh/profiles/web/node_modules/dsh-omni-workstation/lib/index.js -> <...>/dsh-omni-workstation.
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
let activeConfig = null

/** True when this composition serves the web surface (settings page + /omni routes). */
function hasWebServer() {
  try {
    return !!(appCtx && typeof appCtx.get === 'function' && appCtx.get('webServer') !== undefined)
  } catch {
    return false
  }
}

/**
 * Best-effort levelled logger. `ctx.logger` is the structured sink; it does not
 * reach the terminal in every composition, so a CLI/headless run (no webServer)
 * also echoes the line to stderr — there the boot report is the ONLY feedback a
 * terminal user gets. Warnings echo everywhere; plain info stays quiet in web.
 */
function omniLog(level, message) {
  const line = '[dsh-omni-workstation] ' + message
  const logger = appCtx && appCtx.logger
  const fn = logger && typeof logger[level] === 'function' ? logger[level] : null
  if (fn) {
    try { fn.call(logger, line) } catch { /* fall through */ }
  }
  const echo = !fn || level === 'warn' || level === 'error' || !hasWebServer()
  if (echo) {
    try { console.error(line) } catch { /* ignore */ }
  }
}

const errText = (e) => String(e && e.message ? e.message : e)

function configPathInfo() {
  try {
    return resolveActiveConfig({ pluginDir: PLUGIN_DIR })
  } catch (e) {
    // A broken DSH_HOME must never take the plugin down: keep the pre-v2.14
    // install-dir behaviour instead.
    const file = join(PLUGIN_DIR, 'omni-vision.json')
    omniLog('warn', 'config path resolution failed, using the plugin dir: ' + errText(e))
    return { file, backupFile: file + '.bak', pluginFile: file, homeFile: file, source: 'plugin', dshHome: PLUGIN_DIR }
  }
}

function activeConfigPaths() {
  const next = configPathInfo()
  if (activeConfig === null) {
    activeConfig = next
  } else if (activeConfig.file !== next.file) {
    omniLog('info', 'config path changed: ' + activeConfig.file + ' -> ' + next.file)
    activeConfig = next
  }
  return activeConfig
}

function configFile() {
  // Test override (DSH_OMNI_WORKSTATION_CONFIG_DIR) is honoured inside
  // resolveActiveConfig, so importing this file directly still points the
  // config at the suite's own temp dir.
  return activeConfigPaths().file
}

function backupFile() {
  // Recovery copy always sits beside the config file (never in $HOME root).
  return activeConfigPaths().backupFile
}

// Keep the packaged JSON Schema beside the config file so an editor resolves
// `"$schema": "omni-vision.schema.json"` from either location. Best-effort:
// a read-only install dir must never break config persistence.
const PACKAGED_SCHEMA_URL = new URL('../' + SCHEMA_FILE_NAME, import.meta.url)

function ensureSchemaBeside(file) {
  try {
    const target = join(configDirOf(file), SCHEMA_FILE_NAME)
    const src = readFileSync(PACKAGED_SCHEMA_URL)
    if (existsSync(target)) {
      try { if (readFileSync(target).equals(src)) return target } catch { /* rewrite below */ }
    }
    writeFileSync(target, src)
    return target
  } catch (e) {
    omniLog('warn', 'JSON Schema copy failed (editor completion disabled): ' + errText(e))
    return null
  }
}

/** Atomic write: temp file in the same directory + rename, so a concurrent
 * profile never parses a half-written config. Falls back to a plain write. */
function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid
  try {
    writeFileSync(tmp, data, 'utf8')
    renameSync(tmp, file)
    return
  } catch (e) {
    try { writeFileSync(file, data, 'utf8') } catch (e2) { throw e2 }
    try { unlinkSync(tmp) } catch { /* ignore */ }
  }
}

async function loadConfig(ctx) {
  const file = configFile()
  try {
    if (!existsSync(file)) {
      // Clean install: a missing config file means fresh start. Normalize +
      // persist immediately so the first open (web panel or CLI run) already has
      // the default video card / imggen preset. Do NOT auto-restore from .bak —
      // that re-injects old API keys after uninstall/reinstall.
      const fresh = normalizeConfig(defaultConfig())
      try { storeConfig(ctx, fresh) } catch (e) { omniLog('warn', 'fresh config write failed: ' + errText(e)) }
      afterConfigLoaded(ctx, fresh, false)
      return fresh
    }
    const loaded = normalizeConfig(JSON.parse(readFileSync(file, 'utf8')))
    afterConfigLoaded(ctx, loaded, true)
    return loaded
  } catch (e) {
    // The user's file is never rewritten here: a hand-edited config with one
    // typo must not be silently replaced by the backup. The recovery copy is
    // read in memory only, so registered tools keep working meanwhile.
    omniLog('warn', 'config unreadable — file left untouched: ' + file + ' (' + errText(e) + ')')
    const bak = backupFile()
    if (existsSync(bak)) {
      try {
        const recovered = normalizeConfig(JSON.parse(readFileSync(bak, 'utf8')))
        afterConfigLoaded(ctx, recovered, false)
        return recovered
      } catch (e2) {
        omniLog('warn', 'backup fallback also failed: ' + errText(e2))
      }
    }
    const fallback = normalizeConfig(defaultConfig())
    afterConfigLoaded(ctx, fallback, false)
    return fallback
  }
}

// v2.17: shared post-load bookkeeping — the prompt section reads `liveCfg`
// synchronously (system-prompt assembly cannot await), and the version guard
// compares the running build against the last one this config saw.
let liveCfg = null
function afterConfigLoaded(ctx, cfg, canPersist) {
  liveCfg = cfg
  try {
    const last = cfg.meta && cfg.meta.lastKnownVersion ? cfg.meta.lastKnownVersion : ''
    if (!last) {
      versionGuard = { current: pkgVersion, lastKnown: pkgVersion, downgraded: false }
      if (!versionGuardChecked) { versionGuardChecked = true; if (canPersist) persistKnownVersion(ctx, cfg) }
      return
    }
    const cmp = compareSemverLoose(pkgVersion, last)
    versionGuard = { current: pkgVersion, lastKnown: last, downgraded: cmp < 0 }
    if (cmp < 0 && !versionGuardChecked) {
      versionGuardChecked = true
      omniLog('warn', 'running build ' + pkgVersion + ' is OLDER than the last recorded ' + last +
        ' — the profile dependency likely re-pinned this plugin to an older registry version; reinstall the newer build (see README install section)')
    } else if (cmp > 0) {
      versionGuardChecked = true
      if (canPersist) persistKnownVersion(ctx, cfg)
    }
  } catch { /* the guard must never break config loading */ }
}
function persistKnownVersion(ctx, cfg) {
  try {
    if (!cfg || !cfg.meta) return
    if (cfg.meta.lastKnownVersion === pkgVersion) return
    cfg.meta.lastKnownVersion = pkgVersion
    void storeConfig(ctx, cfg).catch(() => {})
  } catch { /* best-effort */ }
}

async function storeConfig(ctx, cfg) {
  const file = configFile()
  try { mkdirSync(configDirOf(file), { recursive: true }) } catch (e) {
    omniLog('warn', 'config dir create failed: ' + errText(e))
  }
  ensureSchemaBeside(file)
  // `$schema` is re-added on every write: normalizeConfig() only returns known
  // fields, so the editor hint would otherwise disappear after the first save.
  const normalized = normalizeConfig(cfg)
  const data = JSON.stringify(Object.assign({ $schema: SCHEMA_FILE_NAME }, normalized), null, 2)
  writeJsonAtomic(file, data)
  // v2.17: the prompt section reads the live config synchronously — keep it in
  // sync with what was just persisted so a panel save applies on the next step.
  liveCfg = normalized
  try {
    writeJsonAtomic(backupFile(), data)
  } catch (e) {
    omniLog('warn', 'backup write failed: ' + errText(e))
  }
  // Our own write must not look like an external hand-edit to the hot-reload
  // check (the web panel saves on every keystroke).
  selfWriteStamp = configStamp()
}

// ---------- HTTP (native fetch, UTF-8 throughout) ----------
// v2.5: normalize any WxH / W*H / W×H size string to {width,height} so each
// protocol can re-emit its own required separator (DashScope wants W*H, OpenAI
// family WxH, ComfyUI split width/height). Returns null when unparseable.
function parseSizePair(s) {
  const m = /^(\d{2,5})\s*[xX*×]\s*(\d{2,5})$/.exec(String(s || '').trim())
  if (!m) return null
  const w = Number(m[1])
  const h = Number(m[2])
  return (w >= 64 && w <= 8192 && h >= 64 && h <= 8192) ? { width: w, height: h } : null
}

async function httpJson(url, method, headers, body, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res
    try {
      // Browser-like UA avoids Cloudflare bot detection on some endpoints (e.g. agnes-ai.cn)
      const h = Object.assign({}, headers, {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      })
      res = await fetch(url, {
        method,
        headers: h,
        body: (body !== undefined && method !== 'GET' && method !== 'HEAD') ? JSON.stringify(body) : undefined,
        signal: controller.signal
      })
    } catch (e) {
      if (e && e.name === 'AbortError') {
        return { ok: false, status: 'TIMEOUT', body: null, message: '请求超时（' + timeoutMs + 'ms）' }
      }
      return { ok: false, status: 'NET', body: null, message: String(e && e.message || e) }
    }
    const text = await res.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    return { ok: res.ok, status: res.status, body: parsed, message: text.slice(0, 2000) }
  } finally {
    clearTimeout(timer)
  }
}

// ---------- binary-safe base64 (native, avoids any custom-encoder doubt) ----------
const bytesToBase64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
}
const mimeFor = (filePath) => {
  const lower = String(filePath || '').toLowerCase()
  for (const ext of Object.keys(MIME_BY_EXT)) if (lower.endsWith(ext)) return MIME_BY_EXT[ext]
  return 'image/png'
}

// ---------- image-block rewrite + attachment helpers (vendored from dsh-vision-router) ----------
// Recursively rewrite every image block in a content tree, descending into
// nested `tool-result` content exactly like the harness's own image walk. The
// native text-only adapters reject ANY image block — including one nested
// inside a tool result — so a top-level-only rewrite still leaks images into
// the UNSUPPORTED_CONTENT rejection on every subsequent turn.
// `replace(block)` returns the replacement block(s) — a single block or an
// array — or `undefined` to drop the block. Returns the rewritten array plus
// a changed flag; an untouched input array is returned as-is so callers can
// keep object identity for unchanged messages.
function rewriteImagesDeep(content, replace) {
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const next = []
  for (const block of content) {
    if (block && block.type === 'image') {
      changed = true
      const out = replace(block)
      if (out !== undefined && out !== null) {
        if (Array.isArray(out)) next.push(...out)
        else next.push(out)
      }
      continue
    }
    if (block && Array.isArray(block.content)) {
      const inner = rewriteImagesDeep(block.content, replace)
      if (inner.changed) {
        changed = true
        next.push({ ...block, content: inner.content })
        continue
      }
    }
    next.push(block)
  }
  return { content: changed ? next : content, changed }
}

// Detect the image format from magic bytes instead of the file extension.
// Attachments are stored as content-addressed files WITHOUT an extension,
// so extension-based detection rejects them; analyze_image must sniff.
function sniffMediaType(bytes) {
  if (!bytes || bytes.length < 12) return undefined
  const head = (offset, count) => {
    const parts = []
    for (let i = offset; i < offset + count; i++) parts.push(bytes[i].toString(16).padStart(2, '0'))
    return parts.join('')
  }
  if (head(0, 8) === '89504e470d0a1a0a') return 'image/png'
  if (head(0, 3) === 'ffd8ff') return 'image/jpeg'
  const riff = head(0, 4)
  const webp = head(8, 4)
  if (riff === '52494646' && webp === '57454250') return 'image/webp'
  if (riff === '47494638') return 'image/gif' // GIF87a / GIF89a
  return undefined
}

// Collect distinct durable attachment refs from a session event log. The event
// log is the only place that sees every image that entered the conversation.
// Handles the message-producing event types (`user/message` carries the
// message directly; `assistant/message` and `tool/result` nest it under
// `data.message`) and descends into nested `tool-result` content.
function collectAttachmentRefs(events) {
  const refs = []
  const seen = new Set()
  for (const event of events ?? []) {
    if (!event || !event.data) continue
    let message
    if (event.type === 'user/message') {
      message = event.data
    } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
      message = event.data.message
    } else {
      continue
    }
    if (!message || !Array.isArray(message.content)) continue
    rewriteImagesDeep(message.content, (block) => {
      const attachment = block && block.attachment
      if (attachment && attachment.attachmentId && !seen.has(String(attachment.attachmentId))) {
        seen.add(String(attachment.attachmentId))
        refs.push(attachment)
      }
      return block
    })
  }
  return refs
}

// ---------- session cwd resolution ----------
// The harness does NOT populate `exec.agent.meta.cwd` (verified empty in web
// sessions); the opened workspace path lives on the session's durable header
// (`exec.agent.session.header.cwd`). Fall back across both so generated images
// and artifacts land in the program's opened workspace, not process.cwd().
function sessionCwd(exec) {
  const meta = exec && exec.agent && exec.agent.meta && exec.agent.meta.cwd ? exec.agent.meta.cwd : ''
  if (meta) return meta
  const s = exec && exec.agent && exec.agent.session
  if (s) {
    if (s.header && s.header.cwd) return s.header.cwd
    if (s.cwd) return s.cwd
  }
  return ''
}

// v2.13.1: unified TTS output dir. args.output_dir (absolute/UNC/root) wins;
// relative joins session cwd; empty falls back to <cwd>/.omni-workstation/audio/.
// Never falls back to process.cwd() — artifacts must land in the opened workspace.
function resolveTtsOutputDir(args, exec, label) {
  const rawOut = args && args.output_dir && String(args.output_dir).trim() ? String(args.output_dir).trim() : ''
  if (rawOut && (/^[A-Za-z]:[\\/]/.test(rawOut) || rawOut.startsWith('\\\\') || rawOut.startsWith('/'))) return rawOut
  const cwd = sessionCwd(exec)
  if (!cwd) throw new Error(label + ': 无法确定输出目录（未提供 output_dir 且当前会话无工作区路径）。请显式传入 output_dir。')
  return rawOut ? join(cwd, rawOut) : join(cwd, '.omni-workstation', 'audio')
}

// ---------- shared image resolution (analyze_image + vision toolkit) ----------
// Resolve `image_path` / `attachment_id` from tool args into image bytes + mime.
// Shared by analyze_image and the vision toolkit tools. Error messages are
// matched by the analyze-image-attachment tests (keep them stable).
//
// v2.18: a single image is resolved through `resolveOneImage`; the multi-image
// path (analyze_image only) goes through `resolveImages`, which owns the hard
// count cap. `resolveImage` keeps its exact old contract (attachment_id wins
// over image_path, exactly one image) so the toolkit tools are untouched.
const attachmentShortId = (raw) => String(raw || '').replace(/^sha256:/i, '').slice(0, 8)

/** Resolve one attachment reference, accepting an exact id or a unique prefix. */
function pickAttachmentRef(refs, raw) {
  const q = String(raw || '').trim()
  const exact = refs.find((r) => String(r.attachmentId) === q)
  if (exact) return exact
  const withScheme = /^sha256:/i.test(q) ? q : 'sha256:' + q
  const exact2 = refs.find((r) => String(r.attachmentId) === withScheme)
  if (exact2) return exact2
  // A text-only model only ever sees a truncated handle
  // (`attachment sha256:1a2b3c4d`, dsh-llm textOnlyImageText), so a unique
  // prefix must resolve — otherwise it can never pass an uploaded image back.
  const needle = q.replace(/^sha256:/i, '').toLowerCase()
  if (needle.length >= 4) {
    const hits = refs.filter((r) => String(r.attachmentId || '').replace(/^sha256:/i, '').toLowerCase().startsWith(needle))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw new Error('附件 id 前缀 "' + q + '" 不唯一（命中 ' + hits.length + ' 个），请给更长前缀')
  }
  throw new Error('未知附件 id "' + q + '"（必须来自本次对话中上传的图片）')
}

async function resolveOneImage(exec, kind, raw, label) {
  const ctx = appCtx
  // 单图调用（resolveImage）不传 label，报错文案必须与原版逐字一致
  const prefix = label ? label + '：' : ''
  let buffer
  let mime
  if (kind === 'attachment') {
    const session = exec && exec.agent && exec.agent.session
    if (!session || !Array.isArray(session.events)) {
      throw new Error('当前执行上下文无会话事件日志，无法解析 attachment_id')
    }
    const refs = collectAttachmentRefs(session.events)
    const ref = pickAttachmentRef(refs, raw)
    const attachments = ctx.get('attachments')
    if (!attachments) throw new Error('附件服务不可用')
    const stored = await attachments.readImage(ref)
    buffer = stored && stored.data
    if (!buffer || buffer.length === 0) throw new Error('附件读取失败（无数据）')
    if (buffer.length > MAX_IMAGE_BYTES) throw new Error(prefix + '附件超过 ' + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + 'MB')
    // 附件按内容寻址存储、无扩展名，必须嗅探魔数而非按扩展名判断。
    mime = sniffMediaType(new Uint8Array(buffer)) || 'image/png'
  } else {
    let resolved = raw
    const cwd = sessionCwd(exec) || undefined
    if (cwd && !/^[A-Za-z]:[\\/]/.test(raw) && !raw.startsWith('/') && !raw.startsWith('\\\\')) {
      resolved = join(cwd, raw)
    }
    try {
      buffer = readFileSync(resolved)
      if (buffer.length > MAX_IMAGE_BYTES) throw new Error('文件超过 ' + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + 'MB')
    } catch (e) {
      const inner = String(e && e.message || e)
      throw new Error(prefix + '无法读取图片 "' + raw + '"：' + inner)
    }
    mime = mimeFor(resolved)
  }
  return { buffer, mime }
}

async function resolveImage(exec, args) {
  const attachmentId = String(args && args.attachment_id || '').trim()
  const imagePath = String(args && args.image_path || '').trim()
  if (!attachmentId && !imagePath) {
    throw new Error('必须提供 image_path（图片文件路径）或 attachment_id（上传图片的附件 id）之一')
  }
  if (attachmentId) return resolveOneImage(exec, 'attachment', attachmentId)
  return resolveOneImage(exec, 'path', imagePath)
}

/**
 * v2.18: collect the ordered image references of one analyze_image call.
 * Arrays win over their single-value twins; a call that only uses the old
 * single params keeps the old precedence (attachment_id wins over image_path).
 * Duplicates are dropped while preserving first-seen order.
 */
function collectImageRefs(args) {
  const a = args && typeof args === 'object' ? args : {}
  const list = []
  const seen = new Set()
  const push = (kind, raw) => {
    const v = String(raw == null ? '' : raw).trim()
    if (!v) return
    const key = kind + ':' + (kind === 'path' ? v.toLowerCase() : v.replace(/^sha256:/i, '').toLowerCase())
    if (seen.has(key)) return
    seen.add(key)
    list.push({ kind, value: v })
  }
  const paths = Array.isArray(a.image_paths) ? a.image_paths : []
  const ids = Array.isArray(a.attachment_ids) ? a.attachment_ids : []
  for (const p of paths) push('path', p)
  for (const id of ids) push('attachment', id)
  if (paths.length === 0 && ids.length === 0) {
    const singleId = String(a.attachment_id || '').trim()
    const singlePath = String(a.image_path || '').trim()
    if (singleId) push('attachment', singleId)
    else if (singlePath) push('path', singlePath)
  }
  return list
}

/**
 * v2.18: resolve every image of a multi-image analyze_image call.
 * The count cap is a HARD gate: over-limit calls fail before any network work
 * (no VLM tokens spent) and the message names the current limit.
 */
async function resolveImages(exec, args, limit) {
  const max = clampAnalyzeImageMaxCount(limit)
  const refs = collectImageRefs(args)
  if (refs.length === 0) {
    // 前半句保持 v2.17 原文（既有测试与用户习惯），后半句补多图参数。
    throw new Error('必须提供 image_path（图片文件路径）或 attachment_id（上传图片的附件 id）之一；多图另可用 image_paths / attachment_ids')
  }
  if (refs.length > max) {
    throw new Error('analyze_image 单次最多 ' + max + ' 张图片，本次传入 ' + refs.length + ' 张。请减少图片或分多次调用（上限可在 设置 → 开关扩展 → VLM → 单次最多图片数 调整）。')
  }
  const out = []
  let total = 0
  for (let i = 0; i < refs.length; i++) {
    const label = refs[i].kind === 'path'
      ? String(refs[i].value).split(/[\\/]/).pop() || ('图' + (i + 1))
      : '附件 ' + attachmentShortId(refs[i].value)
    const img = await resolveOneImage(exec, refs[i].kind, refs[i].value, '第 ' + (i + 1) + ' 张（' + label + '）')
    total += img.buffer.length
    if (total > MAX_IMAGES_TOTAL_BYTES) {
      throw new Error('图片合计超过 ' + Math.round(MAX_IMAGES_TOTAL_BYTES / 1024 / 1024) + 'MB（读到第 ' + (i + 1) + ' 张时超限），请减少张数或压缩图片')
    }
    out.push({ buffer: img.buffer, mime: img.mime, label })
  }
  return out
}

// ---------- shared VLM ask (analyze_image + vision toolkit) ----------
// Run one image+question through the configured card failover chain and return
// the parsed answer plus metadata. Extracted from analyze_image's execute so
// ocr_image / detect_elements reuse the exact same request path. The image
// bytes may be Buffer or Uint8Array; downscale/re-encode fallbacks are lazy.
function toImageBytes(buffer) {
  return Buffer.isBuffer(buffer)
    ? buffer
    : (buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : Buffer.from(buffer))
}

/**
 * v2.18: multi-image VLM ask. Every image travels in ONE request (in order), so
 * the configured model can compare them ("图1 和图2 有什么差别").
 * @param {Array<{buffer:Buffer|Uint8Array, mime:string, label?:string}>} images
 */
async function askVlmMulti(ctx, images, question, exec, opts = {}) {
  const cfg = await loadConfig(ctx)
  const signal = opts && opts.signal
  const list = (Array.isArray(images) ? images : [images]).filter(Boolean)
  if (list.length === 0) throw new Error('askVlm: 没有可发送的图片')
  const items = list.map((it) => {
    const bytes = toImageBytes(it.buffer)
    const mime = it.mime || 'image/png'
    const base64 = bytesToBase64(bytes)
    return { bytes, mime, base64, dataUrl: 'data:' + mime + ';base64,' + base64, label: String(it.label || '') }
  })
  // Per-image lazy variants, computed at most once per call.
  const dsCache = items.map(() => undefined)   // undefined = 未计算, null = 不可用
  const altCache = items.map(() => undefined)
  const getDs = (i) => {
    if (dsCache[i] === undefined) {
      dsCache[i] = downscaleImage(items[i].bytes) || null
      if (dsCache[i]) console.log('[dsh-omni-workstation] Image #' + (i + 1) + ' downscaled')
    }
    return dsCache[i]
  }
  const getAlt = (i) => {
    if (altCache[i] === undefined) {
      try {
        altCache[i] = reencodeJpegToPng(items[i].bytes)
      } catch (e) {
        console.error('[dsh-omni-workstation] JPEG 解码失败（重编码兜底不可用）：', String(e && e.message || e))
        altCache[i] = null
      }
    }
    return altCache[i]
  }
  const outcome = await callWithFailover(ctx, cfg, (card, variant) => {
    const ec = effectiveCard(card)
    const sent = items.map((base, i) => {
      let img = base
      // Keyless fallback providers always get the downscaled copy (avoid 413),
      // except when this attempt is already the JPEG→PNG variant.
      if (variant === 'ds' || (!card.apiKey && variant !== 'alt')) {
        const ds = getDs(i)
        if (ds) img = ds
      }
      if (variant === 'alt') {
        const alt = getAlt(i)
        if (alt) img = alt
      }
      return { dataUrl: img.dataUrl, mime: img.mime, base64: img.base64, label: base.label }
    })
    return {
      url: chatUrl(ec),
      headers: protocolHeaders(ec, true),
      body: protocolBody(ec, question, sent)
    }
  }, signal, {
    isJpeg: items.some((it) => it.mime === 'image/jpeg'),
    // A multi-image payload is the only one worth retrying with downscaling.
    allowDownscaleRetry: items.length > 1,
    label: (opts && opts.label) || 'analyze_image'
  })
  const body = outcome.res.body && typeof outcome.res.body === 'object' ? outcome.res.body : {}
  const answer = extractAnswer(outcome.card.protocol, body)
  // usage must be an object when present; omit the key otherwise (the output
  // schema marks it optional, and `null` fails the harness "must be an object"
  // validation).
  const usage = (body.usage && typeof body.usage === 'object' && !Array.isArray(body.usage)) ? body.usage : undefined
  return {
    text: answer,
    body,
    model: String(body.model || outcome.card.model || ''),
    api: String(outcome.card.name || 'unknown'),
    attempts: Number(outcome.attempts) || 1,
    usage,
    imageCount: items.length
  }
}

// Single-image compatibility wrapper (vision toolkit calls this exactly as before).
async function askVlm(ctx, buffer, mime, question, exec, opts = {}) {
  return askVlmMulti(ctx, [{ buffer, mime }], question, exec, opts)
}

// ---------- media resolution (analyze_media): video/audio sniffing + paths ----------
// Video/audio ext -> mime. Separate from MIME_BY_EXT (image-only) so `mimeFor`
// keeps its exact behaviour for the image flow.
const MEDIA_MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg'
}
const mediaMimeFor = (filePath, kind) => {
  const lower = String(filePath || '').toLowerCase()
  for (const ext of Object.keys(MEDIA_MIME_BY_EXT)) if (lower.endsWith(ext)) return MEDIA_MIME_BY_EXT[ext]
  return kind === 'audio' ? 'audio/wav' : 'video/mp4'
}
const MEDIA_VIDEO_EXTS = ['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']
const MEDIA_AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus']
const kindFromExt = (filePath) => {
  const lower = String(filePath || '').toLowerCase()
  if (MEDIA_VIDEO_EXTS.some((e) => lower.endsWith(e))) return 'video'
  if (MEDIA_AUDIO_EXTS.some((e) => lower.endsWith(e))) return 'audio'
  return undefined
}

// Magic-byte sniffing for video/audio containers. Images keep sniffMediaType.
// Returns 'video' | 'audio' | undefined.
function sniffMediaKind(bytes) {
  if (!bytes || bytes.length < 12) return undefined
  const hex = (offset, count) => {
    const parts = []
    for (let i = offset; i < offset + count; i++) parts.push(bytes[i].toString(16).padStart(2, '0'))
    return parts.join('')
  }
  const ascii = (offset, count) => {
    let s = ''
    for (let i = offset; i < offset + count; i++) s += String.fromCharCode(bytes[i])
    return s
  }
  if (hex(4, 4) === '66747970') { // 'ftyp' at offset 4 -> ISO-BMFF (mp4/mov/m4v/m4a)
    const brand = ascii(8, 4)
    if (brand.startsWith('M4A')) return 'audio' // m4a
    return 'video'
  }
  if (hex(0, 4) === '1a45dfa3') return 'video' // EBML: webm / mkv
  if (ascii(0, 4) === 'RIFF') {
    if (ascii(8, 4) === 'AVI ') return 'video'
    if (ascii(8, 4) === 'WAVE') return 'audio'
    return undefined
  }
  if (ascii(0, 4) === 'fLaC') return 'audio'
  if (ascii(0, 4) === 'OggS') return 'audio'
  if (ascii(0, 3) === 'ID3') return 'audio'
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio' // mp3 frame sync
  return undefined
}

// File blocks (uploaded video/audio) arrive as `{type:'file', attachment}` —
// NOT image blocks — so collectAttachmentRefs (which walks image blocks via
// rewriteImagesDeep) can't see them. Mirror that walk for `file` blocks,
// descending into nested `tool-result` content too.
function collectFileAttachmentRefs(events) {
  const refs = []
  const seen = new Set()
  const walk = (content) => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!block) continue
      if (block.type === 'file') {
        const a = block.attachment
        const id = a && (a.attachmentId || a.id)
        if (id && !seen.has(String(id))) {
          seen.add(String(id))
          refs.push(a)
        }
        continue
      }
      if (Array.isArray(block.content)) walk(block.content)
    }
  }
  for (const event of events ?? []) {
    if (!event || !event.data) continue
    let message
    if (event.type === 'user/message') {
      message = event.data
    } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
      message = event.data.message
    } else {
      continue
    }
    if (!message || !Array.isArray(message.content)) continue
    walk(message.content)
  }
  return refs
}

// Resolve `media_path` (video/audio file) or `attachment_id` (uploaded file)
// into bytes + mime + kind. Parallel to resolveImage but independent: media
// files may be large (MAX_MEDIA_BYTES), stored as `file` attachments, and are
// sniffed for a video/audio kind. Never falls back to process.cwd().
async function resolveMedia(exec, args) {
  const ctx = appCtx
  const attachmentId = String(args && args.attachment_id || '').trim()
  const mediaPath = String(args && args.media_path || '').trim()
  if (!attachmentId && !mediaPath) {
    throw new Error('analyze_media: 必须提供 media_path（视频/音频文件路径）或 attachment_id（上传文件的附件 id）之一')
  }
  let buffer
  let kind
  let mime
  if (attachmentId) {
    const session = exec && exec.agent && exec.agent.session
    if (!session || !Array.isArray(session.events)) {
      throw new Error('analyze_media: 当前执行上下文无会话事件日志，无法解析 attachment_id')
    }
    const ref = collectFileAttachmentRefs(session.events).find((r) => String(r.attachmentId || r.id) === String(attachmentId))
    if (!ref) throw new Error('analyze_media: 未知附件 id "' + attachmentId + '"（必须来自本次对话中上传的视频/音频文件）')
    const attachments = ctx && typeof ctx.get === 'function' ? ctx.get('attachments') : null
    if (!attachments || typeof attachments.readFileStream !== 'function') {
      throw new Error('analyze_media: 附件服务不可用（缺少 readFileStream）')
    }
    const chunks = []
    let total = 0
    for await (const chunk of attachments.readFileStream(ref)) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      total += part.length
      if (total > MAX_MEDIA_BYTES) throw new Error('analyze_media: 附件超过 ' + Math.round(MAX_MEDIA_BYTES / 1024 / 1024) + 'MB')
      chunks.push(part)
    }
    buffer = Buffer.concat(chunks)
    if (!buffer || buffer.length === 0) throw new Error('analyze_media: 附件读取失败（无数据）')
    kind = sniffMediaKind(new Uint8Array(buffer)) || kindFromExt(ref && ref.name)
    if (!kind) {
      throw new Error('analyze_media: 无法识别该附件的媒体类型（仅支持 mp4/mov/m4v/webm/mkv/avi 与 mp3/wav/m4a/flac/ogg）')
    }
    mime = mediaMimeFor(ref && ref.name, kind)
  } else {
    let resolved = mediaPath
    // v0.1.1: a relative path REQUIRES a session workspace. Silently falling
    // back to process.cwd() would read (or write) outside the opened workspace;
    // mirror show_video and fail loudly instead.
    if (!isAbsoluteLocalPath(mediaPath)) {
      const cwd = sessionCwd(exec)
      if (!cwd) throw new Error('analyze_media: 无法确定会话工作目录，无法解析相对路径：' + mediaPath)
      resolved = join(cwd, mediaPath)
    }
    let buf
    try {
      buf = readFileSync(resolved)
    } catch (e) {
      throw new Error('analyze_media: 无法读取媒体文件 "' + mediaPath + '"：' + String(e && e.message || e))
    }
    if (buf.length > MAX_MEDIA_BYTES) {
      throw new Error('analyze_media: 媒体文件超过 ' + Math.round(MAX_MEDIA_BYTES / 1024 / 1024) + 'MB（' + mediaPath + '）')
    }
    buffer = buf
    // Extension fallback is allowed for local paths only (attachments are
    // content-addressed and have no extension).
    kind = sniffMediaKind(new Uint8Array(buffer)) || kindFromExt(resolved)
    if (!kind) {
      throw new Error('analyze_media: 无法识别媒体文件 "' + mediaPath + '" 的类型（仅支持 mp4/mov/m4v/webm/mkv/avi 与 mp3/wav/m4a/flac/ogg）')
    }
    mime = mediaMimeFor(resolved, kind)
  }
  return { buffer, mime, kind }
}

// ---------- shared media ask (analyze_media) ----------
// Run one video/audio + question through the card failover chain, restricted to
// cards that (a) have this modality switched on and (b) use a protocol that can
// actually carry the media (protocolMediaBody !== null). Cards that cannot
// carry it are skipped entirely by callWithFailover (buildReq -> null), and the
// fallback-model loop never runs (skipFallback). Returns the askVlm shape.
async function askMedia(ctx, cfg, buffer, mime, kind, question, exec, opts = {}) {
  // v2.13 STT-first conflict (L2): once STT is configured the audio channel is
  // closed — the transcribe tool owns audio. Runs BEFORE any card filtering or
  // network so no call is wasted. kind 'video' is never affected.
  if (kind === 'audio' && isSttLive(cfg)) {
    throw new Error('analyze_media: 音频通道已由 transcribe 工具接管（STT 已配置）。请改用 transcribe 工具转写音频；本工具仅支持视频分析。')
  }
  const signal = opts && opts.signal
  const bytes = Buffer.isBuffer(buffer)
    ? buffer
    : (buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : Buffer.from(buffer))
  const base64 = bytesToBase64(bytes)
  const dataUrl = 'data:' + mime + ';base64,' + base64
  const modality = kind === 'audio' ? '音频' : '视频'
  const supporting = validCards(cfg).filter((c) => c[kind] === true && protocolMediaSupported(effectiveCard(c)))
  if (supporting.length === 0) {
    throw new Error('analyze_media: 没有开启' + modality + '模态的模型卡片（请在设置页为卡片勾选"' + modality + '"）')
  }
  const outcome = await callWithFailover(ctx, cfg, (card) => {
    // Per-card modality gate: a card without this modality switch is skipped
    // entirely (buildReq -> null ⇒ no attempt, no retry, not recorded in `last`).
    if (card[kind] !== true) return null
    const ec = effectiveCard(card)
    const body = protocolMediaBody(ec, question, dataUrl, mime, base64, kind)
    if (!body) return null // protocol cannot carry this media → skip
    return { url: chatUrl(ec), headers: protocolHeaders(ec, true), body }
  }, signal, { ...opts, skipFallback: true, label: 'analyze_media' })
  const body = outcome.res.body && typeof outcome.res.body === 'object' ? outcome.res.body : {}
  const answer = extractAnswer(outcome.card.protocol, body)
  const usage = (body.usage && typeof body.usage === 'object' && !Array.isArray(body.usage)) ? body.usage : undefined
  return {
    text: answer,
    body,
    model: String(body.model || outcome.card.model || ''),
    api: String(outcome.card.name || 'unknown'),
    attempts: Number(outcome.attempts) || 1,
    usage
  }
}

// v2.13 STT-first conflict (L1): pure decision for the tools/pre-execute gate.
// Returns '' (allow) unless STT is active and the call is an analyze_media
// audio request; a non-empty string is the model-facing deny reason.
// Audio test: kindFromExt knows the shared containers (.mp4/.mov/.webm are
// video — never denied); STT_AUDIO_EXTS adds the STT-only extensions (.mpga/
// .aac/.mpeg) that kindFromExt does not know. Never throws.
function sttAudioDenyReason(sttActive, toolName, args, events) {
  try {
    if (sttActive !== true || toolName !== 'analyze_media') return ''
    const isAudioName = (name) => {
      const kind = kindFromExt(name)
      if (kind === 'video') return false
      if (kind === 'audio') return true
      const lower = String(name || '').toLowerCase()
      return STT_AUDIO_EXTS.some((ext) => lower.endsWith(ext))
    }
    const a = args && typeof args === 'object' ? args : {}
    const mediaPath = String(a.media_path || '').trim()
    if (mediaPath) {
      if (!isAudioName(mediaPath)) return ''
      return '音频转写已由 transcribe 工具接管：请调用 transcribe（audio_path="' + mediaPath + '"）。analyze_media 仅用于视频分析。'
    }
    const attachmentId = String(a.attachment_id || '').trim()
    if (attachmentId) {
      const ref = collectFileAttachmentRefs(events).find((r) => String(r && (r.attachmentId || r.id)) === attachmentId)
      if (ref && isAudioName(ref.name)) {
        return '音频转写已由 transcribe 工具接管：请调用 transcribe（attachment_id="' + attachmentId + '"）。analyze_media 仅用于视频分析。'
      }
    }
    return ''
  } catch {
    return ''
  }
}

// v2.13.2 / v2.17 / v2.20: "native vision first" gate for analyze_image.
// v2.20 makes it ON by default (globalConfig.nativeVisionGate, explicit false
// still honored). When armed (gate ON + dynamic adaptation ON) and the current
// source model DECLARES image input, the model should use its own vision (direct
// image blocks / read_image) first; analyze_image is denied unless the call
// reports a native-vision failure or a special need such as review/recheck
// (native_vision_failed:true) — the escape hatch for mis-declared models and
// precision work.
// Scope: analyze_image only. Video/audio keep their own tools (analyze_media /
// transcribe — the harness has no native video/audio channel), and the
// purpose-specific toolkit tools (zoom/sample_colors/image_diff/ocr/detect)
// stay callable since they are not a substitute for just viewing the image.
function nativeVisionDenyReason(gate, dynamicAdapt, acceptsImages, toolName, args) {
  try {
    if (gate !== true || dynamicAdapt !== true || acceptsImages !== true) return ''
    if (toolName !== 'analyze_image') return ''
    const a = args && typeof args === 'object' ? args : {}
    if (a.native_vision_failed === true) return ''
    return 'analyze_image 未执行：当前模型可直接看图，请直接查看图片（或 read_image）。若你实际看不到图片或特殊场景需要调用analyze_image，重试并传 native_vision_failed: true。'
  } catch {
    return ''
  }
}

// ---------- tool-result image stripping (token optimization) ----------
// A tool result that renders an image block (show_image) is persisted as a
// durable `tool/result` event and then flows into EVERY later request through
// `Session.deriveMessages()` — including compaction, which reads the session
// directly and bypasses agent/request. A text-only main model (pi-ai text
// routes) rejects such nested images with UNSUPPORTED_CONTENT and the session
// can stall forever. The fix has two layers, both run from an agent/pre-step
// listener:
//   1. shadow-sanitize historical `tool/result` events on the session surface
//      (`surfaceOp: {op:'replace'}`, the same mechanism the host compaction
//      pruner uses) so ANY later deriveMessages sees markers instead of images;
//   2. sanitize tool-result messages in the pre-step claimed messages.
// The Web UI transcript renders append-origin events, so the user still sees
// the image; only the model-visible surface is sanitized. User-message images
// are NOT touched (they are the admission-gated ones the harness allows).

function toolImageMarker(block) {
  const attachment = block && block.attachment ? block.attachment : {}
  const id = attachment.attachmentId || attachment.id || 'unknown'
  const name = attachment.name || 'tool image'
  return {
    type: 'text',
    text: '[工具结果中包含图片「' + name + '」，附件 id「' + id + '」。该图片未随本次请求发送以节省 token；如需查看其内容，请' + viewImageToolHint() + '（传入该附件 id 或对应图片路径）。]'
  }
}

// Recursively detect an image block anywhere in a content tree.
function blocksHaveImage(content) {
  if (!Array.isArray(content)) return false
  return content.some((b) => (b && b.type === 'image') || (Array.isArray(b && b.content) && blocksHaveImage(b.content)))
}

// Recursively freeze a plain structured-clone tree (the session log keeps its
// messages deep-frozen; replacements must match).
function deepFreezeLocal(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreezeLocal(value[key])
    Object.freeze(value)
  }
  return value
}

// Build the sanitized, deep-frozen copy of a tool-result message: identical to
// the original except that every image block (top-level or nested) is replaced
// with a text marker. Returns the original object when it has no image.
function sanitizeToolResultMessage(message) {
  if (!message || !Array.isArray(message.content)) return message
  const result = rewriteImagesDeep(message.content, toolImageMarker)
  if (!result.changed) return message
  const clone = structuredClone(message)
  clone.content = result.content
  return deepFreezeLocal(clone)
}

// Incrementally scan a session's surface for `tool/result` events whose message
// contains an image block, and shadow them with a sanitized replacement event
// so `Session.deriveMessages()` (normal requests AND compaction) yields markers.
// `session -> { count, done }` keeps the scan cheap across many turns.
const sessionSurfaceScans = new WeakMap()
function sanitizeSessionToolResults(session, logger) {
  if (!session) return
  let events
  let nodes
  try {
    events = session.events
    nodes = session.surface && session.surface.nodes
  } catch {
    return // not a host Session: nothing to sanitize
  }
  if (!Array.isArray(events) || !Array.isArray(nodes) || nodes.length === 0) return
  let scan = sessionSurfaceScans.get(session)
  if (!scan) {
    scan = { count: 0, done: new Set() }
    sessionSurfaceScans.set(session, scan)
  }
  // Compaction replaces the surface wholesale; a shrunk node list means the
  // positional cursor is stale, so restart from the head. Kept decisions are
  // memoized in `done`, so a restart is a cheap no-op for examined events.
  if (nodes.length < scan.count) {
    scan.count = 0
    scan.done = new Set()
  }
  if (nodes.length === scan.count) return
  const newSeqs = nodes.slice(scan.count)
  for (const seq of newSeqs) {
    const event = events[seq]
    if (!event || event.type !== 'tool/result' || scan.done.has(seq)) continue
    const message = event.data && event.data.message
    if (!message || !Array.isArray(message.content) || !blocksHaveImage(message.content)) {
      scan.done.add(seq)
      continue
    }
    const sanitized = sanitizeToolResultMessage(message)
    if (sanitized === message) {
      scan.done.add(seq)
      continue
    }
    try {
      session.append(
        'tool/result',
        { ...event.data, message: sanitized },
        {
          surfaceOp: { op: 'replace', start: seq, end: seq },
          sourceEventSeqs: [seq],
        },
      )
      scan.done.add(seq)
      logger?.info?.('omni-workstation: sanitized a tool-result image block out of the model surface (event seq %s)', seq)
    } catch (error) {
      // A failed shadow leaves the original event on the surface: the session
      // stays usable instead of crashing the step.
      logger?.warn?.('omni-workstation: could not sanitize tool-result image at event seq %s (%s)', seq, String(error && error.message || error))
    }
  }
  scan.count += newSeqs.length
}

// ---------- JPEG→PNG re-encode fallback ----------
// Some local servers (llama.cpp / stb_image) reject certain JPEG encodings
// with a 400 "Failed to load image or audio file" while PNG always decodes.
// Decode with the vendored jpeg-js decoder, re-encode as PNG with node:zlib.
function reencodeJpegToPng(buffer) {
  const img = jpegJs.decode(buffer, { useTArray: true, formatAsRGBA: true })
  const png = encodePng(img.data, img.width, img.height)
  const b64 = png.toString('base64')
  return { mime: 'image/png', base64: b64, dataUrl: 'data:image/png;base64,' + b64 }
}

// Downscale an image to fit within maxPixels (default 4MP) using nearest-neighbor
// sampling. Decodes any format jpeg-js can read (JPEG/PNG/etc), downscales, and
// re-encodes as PNG. Returns null if the image cannot be decoded or is already small.
const DOWNSCALE_MAX_PIXELS = 4000000
function downscaleImage(buffer) {
  try {
    const img = jpegJs.decode(buffer, { useTArray: true, formatAsRGBA: true })
    if (!img || !img.width || !img.height) return null
    var pixels = img.width * img.height
    if (pixels <= DOWNSCALE_MAX_PIXELS) return null // already small enough
    var scale = Math.sqrt(DOWNSCALE_MAX_PIXELS / pixels)
    var newW = Math.max(1, Math.round(img.width * scale))
    var newH = Math.max(1, Math.round(img.height * scale))
    var out = new Uint8Array(newW * newH * 4)
    for (var y = 0; y < newH; y++) {
      var srcY = Math.min(img.height - 1, Math.floor(y / scale))
      for (var x = 0; x < newW; x++) {
        var srcX = Math.min(img.width - 1, Math.floor(x / scale))
        var srcIdx = (srcY * img.width + srcX) * 4
        var dstIdx = (y * newW + x) * 4
        out[dstIdx] = img.data[srcIdx]
        out[dstIdx + 1] = img.data[srcIdx + 1]
        out[dstIdx + 2] = img.data[srcIdx + 2]
        out[dstIdx + 3] = img.data[srcIdx + 3]
      }
    }
    var png = encodePng(out, newW, newH)
    var b64 = png.toString('base64')
    return { mime: 'image/png', base64: b64, dataUrl: 'data:image/png;base64,' + b64, width: newW, height: newH }
  } catch (e) {
    return null
  }
}

// ---------- protocol-aware request building ----------
const trimBase = (s) => String(s || '').trim().replace(/\/+$/, '')

function chatUrl(card) {
  const base = trimBase(card.endpoint)
  if (!base) return ''
  switch (card.protocol) {
    case 'openai-completions':
      return /\/chat\/completions$/.test(base) ? base : base + '/chat/completions'
    case 'openai-responses':
      return /\/responses$/.test(base) ? base : base + '/responses'
    case 'anthropic-messages':
      if (/\/v1\/messages$/.test(base)) return base
      return /\/v1$/.test(base) ? base + '/messages' : base + '/v1/messages'
    case 'google-gemini':
      if (/\/models\/[^/]+:generateContent$/.test(base)) return base
      return base + '/models/' + encodeURIComponent(card.model || '') + ':generateContent'
    default:
      return base + '/chat/completions'
  }
}

function modelsUrl(card) {
  const base = trimBase(card.endpoint)
  if (!base) return ''
  if (card.provider === 'ollama') {
    // Ollama 的 OpenAI 兼容模型列表挂在 /v1/models
    if (/\/models$/.test(base)) return base
    return /\/v1$/.test(base) ? base + '/models' : base + '/v1/models'
  }
  if (/\/models$/.test(base)) return base
  if (/\/chat\/completions$/.test(base)) return base.replace(/\/chat\/completions$/, '/models')
  if (/\/responses$/.test(base)) return base.replace(/\/responses$/, '/models')
  if (/\/v1\/messages$/.test(base)) return base.replace(/\/v1\/messages$/, '/v1/models')
  if (card.protocol === 'anthropic-messages') {
    return /\/v1$/.test(base) ? base + '/models' : base + '/v1/models'
  }
  if (card.protocol === 'google-gemini') {
    return (/\/v1$/.test(base) || /\/v1beta$/.test(base)) ? base + '/models' : base + '/v1beta/models'
  }
  return base + '/models'
}

function protocolHeaders(card, withJson) {
  const h = { Accept: 'application/json' }
  if (withJson) h['Content-Type'] = 'application/json'
  switch (card.protocol) {
    case 'anthropic-messages':
      h['x-api-key'] = card.apiKey
      h['anthropic-version'] = '2023-06-01'
      break
    case 'google-gemini':
      h['x-goog-api-key'] = card.apiKey
      break
    default:
      if (card.apiKey) h.Authorization = 'Bearer ' + card.apiKey
  }
  return h
}

/**
 * v2.18: one question may carry several images. When it does, the text block
 * lists them in order ("图1：a.png") so the model can resolve "图1/图2" in the
 * question even if a provider drops file names. A single-image call produces
 * exactly the pre-v2.18 text (no prefix), so old tests and old callers are
 * byte-identical.
 */
function buildProtocolText(question, images) {
  if (!Array.isArray(images) || images.length <= 1) return question
  const lines = images.map((img, i) => '图' + (i + 1) + '：' + (img.label || ('图片' + (i + 1))))
  return lines.join('\n') + '\n\n' + question
}

function protocolBody(card, question, dataUrlOrImages, mime, base64) {
  const images = Array.isArray(dataUrlOrImages)
    ? dataUrlOrImages.map((im) => ({
      dataUrl: im && im.dataUrl,
      mime: (im && im.mime) || 'image/png',
      base64: (im && im.base64) || '',
      label: String((im && im.label) || '')
    }))
    : [{ dataUrl: dataUrlOrImages, mime, base64, label: '' }]
  const text = buildProtocolText(question, images)
  switch (card.protocol) {
    case 'openai-completions': {
      return {
        model: card.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text },
            ...images.map((im) => ({ type: 'image_url', image_url: { url: im.dataUrl } }))
          ]
        }],
        max_tokens: card.maxOutput || 32768,
        stream: false
      }
    }
    case 'openai-responses':
      return {
        model: card.model,
        input: [{
          role: 'user',
          content: [
            { type: 'input_text', text },
            ...images.map((im) => ({ type: 'input_image', image_url: im.dataUrl }))
          ]
        }],
        max_output_tokens: card.maxOutput || 32768,
        store: false,
        stream: false
      }
    case 'anthropic-messages':
      return {
        model: card.model,
        max_tokens: card.maxOutput || 32768,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text },
            ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.base64 } }))
          ]
        }]
      }
    case 'google-gemini':
      return {
        contents: [{
          role: 'user',
          parts: [
            { text },
            ...images.map((im) => ({ inline_data: { mime_type: im.mime, data: im.base64 } }))
          ]
        }],
        generationConfig: { maxOutputTokens: card.maxOutput || 32768 }
      }
    default:
      return null
  }
}

function audioFormatFromMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3'
  return 'wav'
}

// Media-aware (video/audio) request body. Image flow stays on protocolBody.
// Shapes come from the T1 probe (.omo/evidence/task-1-omni-modality-media-display.md),
// not from docs: video rides as `image_url` with a `data:video/...` URL — a
// `video_url` block is silently dropped (prompt_tokens falls back to the text-only
// floor), so it must never be emitted. Unproven protocols return null = "this card
// cannot carry this media", and the caller skips the card.
function protocolMediaBody(card, question, dataUrl, mime, base64, kind) {
  if (kind !== 'video' && kind !== 'audio') return null
  switch (card.protocol) {
    case 'openai-completions': {
      const media = kind === 'video'
        ? { type: 'image_url', image_url: { url: dataUrl } }
        : { type: 'input_audio', input_audio: { data: base64, format: audioFormatFromMime(mime) } }
      return {
        model: card.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: question },
            media
          ]
        }],
        max_tokens: card.maxOutput || 32768,
        stream: false
      }
    }
    case 'google-gemini':
      return {
        contents: [{
          role: 'user',
          parts: [
            { text: question },
            { inline_data: { mime_type: mime, data: base64 } }
          ]
        }],
        generationConfig: { maxOutputTokens: card.maxOutput || 32768 }
      }
    // openai-responses / anthropic-messages: not probed, shape unknown -> cannot carry.
    default:
      return null
  }
}

// Single source of truth for "can this card carry video/audio": probe the media
// body builder with a video kind. null = unsupported protocol.
const protocolMediaSupported = (card) => protocolMediaBody(card, '', '', '', '', 'video') !== null

// ---------- protocol-aware response parsing ----------
function extractAnswer(protocol, body) {
  if (!body || typeof body !== 'object') return ''
  const textParts = (arr) => {
    if (!Array.isArray(arr)) return []
    return arr.filter((p) => p && typeof p.text === 'string' && p.text.length > 0).map((p) => p.text)
  }
  switch (protocol) {
    case 'anthropic-messages':
      return textParts(body.content).join('\n')
    case 'google-gemini':
      if (body.candidates && Array.isArray(body.candidates) && body.candidates[0] &&
          body.candidates[0].content && Array.isArray(body.candidates[0].content.parts)) {
        return textParts(body.candidates[0].content.parts).join('\n')
      }
      return ''
    case 'openai-responses': {
      if (typeof body.output_text === 'string' && body.output_text.length > 0) return body.output_text
      if (Array.isArray(body.output)) {
        const parts = []
        for (const item of body.output) {
          if (item && item.type === 'message' && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c && c.type === 'output_text' && typeof c.text === 'string' && c.text.length > 0) parts.push(c.text)
            }
          }
        }
        return parts.join('\n')
      }
      return ''
    }
    case 'openai-completions':
    default: {
      if (body.choices && Array.isArray(body.choices) && body.choices[0]) {
        const first = body.choices[0]
        const msg = first.message
        if (msg) {
          if (typeof msg.content === 'string' && msg.content.length > 0) return msg.content
          if (Array.isArray(msg.content)) {
            const parts = msg.content
              .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
              .map((p) => p.text)
            if (parts.length > 0) return parts.join('\n')
          }
        }
        if (typeof first.text === 'string' && first.text.length > 0) return first.text
      }
      return ''
    }
  }
}

// ---------- failover (single-request, no sticky state) ----------
const RETRYABLE = new Set(['402', '408', '429', '500', '502', '503', '504', 'NET'])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function callWithFailover(ctx, cfg, buildReq, signal, opts) {
  const cards = validCards(cfg)
  const skipFallback = !!(opts && opts.skipFallback)
  const label = (opts && opts.label) || 'analyze_image'
  if (cards.length === 0 && (skipFallback || !fallbackHasModels(cfg))) {
    throw new Error('analyze_image: 无可用 VLM 配置。请在 Web 设置页"多模态"中至少配置一张完整的 API 卡片（endpoint + model，自定义供应商还需 apiKey）。')
  }
  const retryCount = cfg.retryCount
  const gc = cfg.globalConfig || defaultGlobalConfig()
  const retrySet = new Set(gc.retryStatusCodes.split(',').map(function (s) { return s.trim() }).filter(Boolean))
  let last = null
  // v2.18: buildReq receives a *variant* instead of a pre-built alt image, so a
  // multi-image call can re-encode or downscale EVERY image lazily:
  //   'normal' | 'alt' (JPEG→PNG after a 400/415) | 'ds' (downscale after a 413)
  // Each variant is attempted at most once per whole call (not per card).
  let variant = 'normal'
  let altTried = false
  let dsTried = false
  for (const card of cards) { // 每次调用都从列表顶部开始，无持久状态
    let attempts = 0
    while (true) {
      if (signal && signal.aborted) {
        const e = new Error('analyze_image: 请求已取消')
        e.name = 'AbortError'
        throw e
      }
      const req = buildReq(card, variant)
      if (!req) break // buildReq 返回 null = 该卡无法承载本次内容（如协议不支持该媒体）：整卡跳过、不消耗重试、不记入 last
      attempts += 1
      let res
      if (!req.url) {
        res = { ok: false, status: 'CFG', message: 'endpoint 未配置' }
      } else {
        try {
          res = await httpJson(req.url, 'POST', req.headers, req.body, clampTimeout(card.timeoutMs))
        } catch (e) {
          res = { ok: false, status: 'NET', message: String(e && e.message || e) }
        }
      }
      if (signal && signal.aborted) {
        const e = new Error('analyze_image: 请求已取消')
        e.name = 'AbortError'
        throw e
      }
      if (res.ok) {
        return { card, attempts, res, variant }
      }
      last = { cardName: card.name, status: res.status, message: res.message, attempts }
      // v2.18: a payload-too-large reject on a multi-image call is retried once
      // with every image downscaled (same card, no backoff).
      if (!dsTried && opts && opts.allowDownscaleRetry && (String(res.status) === '413' || String(res.status) === '400')) {
        dsTried = true
        variant = 'ds'
        last.fallback = true
        continue
      }
      // JPG fallback: a 400/415 on a JPEG payload may be a server-side decode
      // failure (e.g. llama.cpp stb_image rejecting a specific JPG encoding).
      // Re-encode once to PNG and retry the same card immediately.
      if (!altTried && opts && opts.isJpeg && (res.status === 400 || res.status === 415)) {
        altTried = true
        variant = 'alt'
        last.fallback = true
        continue // 同卡立即用 PNG 重试一次（不计入退避）
      }
      if (String(res.status) === 'TIMEOUT') break // 超时说明该卡太慢：直接回退下一张，不重试
      if (!retrySet.has(String(res.status))) break // 不可重试错误：直接回退下一张
      if (attempts >= retryCount) break // 单卡达到重试上限：回退下一张（或最后一张则报错中止）
      var is429 = String(res.status) === '429'
      await sleep(Math.min((is429 ? gc.backoff429Base : gc.backoffBase) * attempts, is429 ? gc.backoff429Max : gc.backoffMax))
    }
  }
  // --- Fallback models (keyless providers, used when all user cards fail) ---
  // Media calls pass skipFallback: fallback models carry no modality switch and
  // must never be sent video/audio. v2.17: the user-facing switch also gates it.
  const fbCfg = cfg.fallbackConfig || defaultFallbackConfig()
  const fbMeta = FALLBACK_PROVIDERS[fbCfg.provider]
  if (!skipFallback && fbMeta && fallbackHasModels(cfg)) {
    for (const modelId of fbCfg.models) {
      let attempts = 0
      while (true) {
        if (signal && signal.aborted) { const e = new Error('analyze_image: 请求已取消'); e.name = 'AbortError'; throw e }
        attempts += 1
        const fbCard = { name: '兜底:' + modelId, provider: fbCfg.provider, protocol: fbMeta.protocol, endpoint: fbMeta.endpoint, apiKey: '', model: modelId, timeoutMs: fbCfg.timeoutMs, maxOutput: 32768 }
        const ec = effectiveCard(fbCard)
        const req = buildReq(ec, variant)
        let res
        if (!req.url) {
          res = { ok: false, status: 'CFG', message: 'endpoint 未配置' }
        } else {
          try {
            res = await httpJson(req.url, 'POST', req.headers, req.body, clampTimeout(fbCard.timeoutMs, 120000))
          } catch (e) {
            res = { ok: false, status: 'NET', message: String(e && e.message || e) }
          }
        }
        if (signal && signal.aborted) { const e = new Error('analyze_image: 请求已取消'); e.name = 'AbortError'; throw e }
        if (res.ok) {
          return { card: fbCard, attempts, res, variant, isFallback: true }
        }
        last = { cardName: '兜底:' + modelId, status: res.status, message: res.message, attempts }
        if (String(res.status) === 'TIMEOUT') break
        if (!retrySet.has(String(res.status))) break
        if (attempts >= retryCount) break
        var is429 = String(res.status) === '429'
        await sleep(Math.min((is429 ? gc.backoff429Base : gc.backoffBase) * attempts, is429 ? gc.backoff429Max : gc.backoffMax))
      }
    }
  }
  const tried = [altTried ? 'JPG→PNG 重编码' : '', dsTried ? '降采样重试' : ''].filter(Boolean)
  const suffix = tried.length > 0 ? '（已尝试' + tried.join(' + ') + '）' : ''
  const d = last
    ? '(' + (last.cardName || '未命名') + ' · ' + last.status + ' · ' + String(last.message).slice(0, 200) + '，尝试 ' + last.attempts + ' 次' + suffix + ')'
    : '(未知错误)'
  throw new Error(label + ': 所有 VLM API 均失败，单次请求内已按列表依次重试并回退：' + d)
}

// ---------- dynamic tool registration (hide when no valid card) ----------
let appCtx = null
let toolDisposer = null
let toolVisible = false
// v2.19: registered analyze_image cap — the description carries the number, so a
// changed setting re-registers the tool (same pattern as mediaSigSeen).
let analyzeMaxSeen = ''
let imggenDisposer = null
let imggenVisible = false
let imggenComfyMode = false
// v2.12: analyze_media (video/audio) gate — registered only when at least one
// valid card has its video or audio modality switch on (0 token otherwise).
let mediaDisposer = null
let mediaVisible = false
// v2.13: signature of the registered analyze_media build ('stt' | 'nostt').
// When the STT flag flips, the tool is re-registered so the description
// switches between the full and the video-only text.
let mediaSigSeen = ''
// v2.11: per-card video tool registration (array of disposers, one per valid card)
let videoDisposers = []
let videoVisible = false
let videoCardSigMap = {}
// v2.11.1: /build-video-tool slash-command disposer (gated on videoBuilderEnabled)
let builderCmdDisposer = null
let builderCmdRegistered = false
// v2.9: voice tools (speak + clone_voice) gate — registered only when voiceEnabled + ttsEnabled + valid voice config
let voiceDisposer = null, voiceVisible = false, voiceSigSeen = ''
let cloneDisposer = null, cloneVisible = false
// v2.13: STT tool (transcribe) gate — registered only when voiceEnabled + sttEnabled + valid STT config
let sttDisposer = null, sttVisible = false, sttSigSeen = ''
// v2.7.2: analyze_image is gated on the VLM module switch; when unregistered,
// image markers must point at the vision toolkit (whose local tools and
// card-backed ocr/detect both work with the VLM module off) instead of a dead
// tool reference.
// v2.11.3: cached dynamicMultimodalAdapt (default on). When on + current model
// accepts images, prefer native vision / read_image and fall back to
// analyze_image only on failure. When off, always point at analyze_image
// (pre-adaptation behavior).
let lastDynamicAdapt = true
// v2.17: cached "native vision first" gate switch (default off).
let lastNativeVisionGate = false
const viewImageToolHint = () => {
  if (!toolVisible) {
    if (visionToolsVisible) {
      return '使用视觉工具箱中当前已注册的本地工具（show_image 展示图片；具体可用工具以当前工具列表为准）'
    }
    if (lastDynamicAdapt && lastSourceAcceptsImages) {
      return '用当前模型自身视觉能力（直接看图或 read_image）识别'
    }
    return '当前会话没有可用的图片分析配置（请在设置中配置有效的 VLM 卡片）'
  }
  // v2.19: native vision depends on the model's declared input, NOT on the
  // opt-in gate. With the gate off (the default) a vision model must still be
  // pointed at its own eyes; only a text-only model needs analyze_image.
  if (lastDynamicAdapt && lastSourceAcceptsImages) {
    return '优先用当前模型自身视觉能力（直接看图或 read_image）识别；只有确实看不到图片内容时才调用 analyze_image 工具'
  }
  return '调用 analyze_image 工具'
}
// vision toolkit tools (zoom/sample_colors/image_diff/ocr/detect/show).
// Registered via buildVisionToolDefs when visionToolsEnabled is on; gated
// independently of vlmEnabled because the local-only tools need no cards.
let visionToolDisposers = []
let visionToolsVisible = false
let visionToolDefNames = ''
// test-only: reset vision toolkit registration state so tests start clean
function _resetVisionTools() {
  for (const dispose of visionToolDisposers) {
    try { dispose() } catch { /* best-effort */ }
  }
  visionToolDisposers = []
  visionToolDefNames = ''
  visionToolsVisible = false
}
// test-only: reset analyze_media registration state so tests start clean
function _resetMedia() {
  if (mediaDisposer) { try { mediaDisposer() } catch { /* best-effort */ } }
  mediaDisposer = null
  mediaVisible = false
  mediaSigSeen = ''
}
// test-only: reset transcribe registration state so tests start clean
function _resetStt() {
  if (sttDisposer) { try { sttDisposer() } catch { /* best-effort */ } }
  sttDisposer = null
  sttVisible = false
  sttSigSeen = ''
}
// provider -> { handle } disposer handles of registered `<provider>-omni-workstation`
// twin routes (the "+ Auto Vision" picker entries gated on the VLM switch).
const twinHandles = new Map()
// v1.8: the last source provider/model used by the agent (tracked via
// agent/request). syncTwins wraps ONLY this provider (one twin, not one
// per provider) so the picker grows by +1 entry instead of doubling.
let lastSourceProvider = null
let lastSourceModel = null
// v2.11.2: whether the last source model declares image input (settings.yaml
// `input: [text, image]` → adapter resolveModel.inputModalities includes 'image').
// Vision models keep tool-result images (native vision preferred); text-only
// models keep the analyze_image sanitize path.
let lastSourceAcceptsImages = false

// v2.12: /omni/media 32 MB cap + the workspace root of each session seen by an
// agent step. v0.1.1: the root is keyed by session — a single global was
// clobbered by whichever agent step ran last, so two concurrent sessions could
// not both serve their own files. Capped at 8 entries (oldest insertion goes
// first) so a long-lived server cannot grow without bound.
const MAX_MEDIA_SERVE_BYTES = 32 * 1024 * 1024
const MAX_MEDIA_ROOTS = 8
const mediaRoots = new Map()
let mediaRootLast = ''
// Two call shapes: (sessionId, cwd) from agent/pre-step, and the legacy
// one-arg (cwd) which lands on the '__default__' key.
const _setMediaRootCwd = (...args) => {
  const two = args.length > 1
  const cwd = String((two ? args[1] : args[0]) || '')
  if (!cwd) return
  const key = two ? String(args[0] || '__default__') : '__default__'
  mediaRoots.delete(key) // re-insert so the cap evicts the least-recent write
  mediaRoots.set(key, cwd)
  while (mediaRoots.size > MAX_MEDIA_ROOTS) mediaRoots.delete(mediaRoots.keys().next().value)
  mediaRootLast = cwd
}
// Known session id → its own root. Unknown / absent id → the most recently
// written root, so a card that did not carry a sessionId keeps working.
const mediaRoot = (sessionId) => {
  const k = sessionId ? String(sessionId) : ''
  if (k && mediaRoots.has(k)) return mediaRoots.get(k)
  return mediaRootLast
}
// Resolve symlinks / junctions so a link that lives INSIDE the workspace but
// points OUTSIDE it is rejected. Any failure (missing file, permission, not a
// link) falls back to the literal path — a failed resolution must never widen
// access, so the fallback is the strict comparison below, not "allow".
const realpathOrSelf = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
// Is `resolved` (absolute) inside `root` (absolute)? Guards `../` traversal.
const isInside = (root, resolved) => {
  const r = relative(realpathOrSelf(root), realpathOrSelf(resolved))
  return r === '' || (!r.startsWith('..') && !isAbsolute(r))
}
// test-only: reset v1.8 module state so tests start from a clean default
function _resetLastSource() { lastSourceProvider = null; lastSourceModel = null; lastSourceAcceptsImages = false }
// test-only: set v1.8 module state so wrapper tests can drive stream delegation
function _setLastSource(provider, model) { lastSourceProvider = provider; lastSourceModel = model }
// test-only: drive the dynamic-multimodal gate without a live request pipeline
function _setLastSourceAcceptsImages(v) { lastSourceAcceptsImages = v === true }

/** Whether the current source model accepts image input (native vision). */
async function sourceModelAcceptsImages(ctx) {
  if (!ctx || !lastSourceProvider || !lastSourceModel) return false
  try {
    const reg = ctx.llm && typeof ctx.llm.registration === 'function' ? ctx.llm.registration(lastSourceProvider) : null
    const original = reg && reg.adapter
    if (!original || typeof original.resolveModel !== 'function') return false
    const info = await original.resolveModel(lastSourceProvider, lastSourceModel)
    return Array.isArray(info && info.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

// v2.19: the description is built per registered cap so the model always sees
// the real number next to the call (the system prompt alone was ignored / lost
// when a user override dropped {{max}}). Scenario order is deliberate: the
// primary use is a model WITHOUT native vision; the secondary use is extra
// precision for a model that can already see. Never call it a "fallback".
function buildAnalyzeToolDef(maxCount = ANALYZE_IMAGE_MAX_DEFAULT) {
  const max = clampAnalyzeImageMaxCount(maxCount)
  return defineTool({
    name: 'analyze_image',
    description: '【图片分析主工具】用来看图并回答关于图片内容的任何问题。场景一（主要）：你自身没有视觉能力、看不到图片时，用它看图——传图片路径或附件 id 和具体问题。场景二（辅助）：你自身能看图，但需要像素级细节、精确色值/坐标、图内文字、UI 布局等更精确的分析时，也可以用它交叉验证。支持一次传多张做对照（image_paths / attachment_ids，按顺序编号图1、图2…）；当前一次最多 ' + max + ' 张，超过会被程序直接拒绝，不会发出请求。只比像素差异（错位、色值变化）请用 image_diff。不要对同一张图重复识别。',
    parameters: {
      image_paths: { type: 'array', items: { type: 'string' }, description: '多张图片路径（按顺序作为图1、图2…）。用于多图对照；当前一次最多 ' + max + ' 张。' },
      attachment_ids: { type: 'array', items: { type: 'string' }, description: '多个附件 id（按顺序作为图1、图2…）。接受完整 id，也接受唯一前缀（如 "sha256:1a2b3c4d"）；当前一次最多 ' + max + ' 张。' },
      image_path: { type: 'string', description: '单张图片文件的本地路径（绝对路径，或相对当前工作目录的路径）。多张请改用 image_paths。' },
      attachment_id: { type: 'string', description: '单个上传图片的附件 id（形如 "sha256:..."）。多张请改用 attachment_ids。' },
      question: { type: 'string', required: true, description: '你想从图片中了解什么（分析需求）。多图时用「图1/图2…」指代，例如"图1 和图2 的按钮有什么区别？"' },
      native_vision_failed: { type: 'boolean', description: '确实看不到图片内容，或审查/复查等特殊场景需要调用本工具时传 true。' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          answer: { type: 'string' },
          model: { type: 'string' },
          api: { type: 'string' },
          attempts: { type: 'number' },
          imageCount: { type: 'number' },
          usage: { type: 'object', additionalProperties: true }
        }
      },
      render: (args, value) => [{
        type: 'text',
        text: value && value.ok
          ? '## 图像分析结果\n\n' + (value.answer || '') + '\n\n— 模型: ' + (value.model || '未知') + ' · 卡片: ' + (value.api || '未知') + ' · 尝试: ' + value.attempts + ' 次' + (value.imageCount > 1 ? ' · 图片: ' + value.imageCount + ' 张（按顺序为图1…图' + value.imageCount + '）' : '')
          : '图像分析失败：' + (value ? (value.detail || JSON.stringify(value)) : '未知错误')
      }]
    },
    async execute(args, exec) {
      const ctx = appCtx
      const question = String(args && args.question || '').trim()
      if (!question) throw new Error('analyze_image: 缺少参数 question（你想从图片中了解什么）')
      const signal = exec && exec.signal ? exec.signal : undefined
      // v2.18: resolveImages owns the HARD count cap — an over-limit call throws
      // here, before any provider request, so no VLM tokens are spent.
      // v2.19: the cap is still read live from config (single source of truth);
      // the description's number follows the registration-time cap and is
      // refreshed by syncToolRegistration() whenever the setting changes.
      const cfgForLimit = await loadConfig(ctx)
      const maxCount = clampAnalyzeImageMaxCount((cfgForLimit.globalConfig || {}).analyzeImageMaxCount)
      const images = await resolveImages(exec, args, maxCount)
      const result = await askVlmMulti(ctx, images, question, exec, { signal })
      const ret = {
        ok: true,
        answer: result.text || '(VLM 未返回文本内容。原始响应：' + String(JSON.stringify(result.body || {})).slice(0, 1500) + ')',
        model: result.model,
        api: result.api,
        attempts: result.attempts,
        imageCount: images.length
      }
      if (result.usage !== undefined) {
        try { ret.usage = JSON.parse(JSON.stringify(result.usage)) } catch { /* skip non-serializable usage */ }
      }
      return ret
    }
  })
}

// Back-compat: the default-cap definition (6). Tests and older imports keep
// using this export; the live registration uses buildAnalyzeToolDef(cap).
const toolDef = buildAnalyzeToolDef()

// ---------- analyze_media (video / audio analysis) tool ----------
// v2.12: mirrors analyze_image but for video/audio. Directly POSTs the media to
// a card API (video rides as an image_url data URL, audio as input_audio — see
// protocolMediaBody). Registration is gated (syncToolRegistration): the schema
// injects only when at least one valid card has video/audio switched on, so it
// costs 0 token otherwise. askMedia restricts the failover chain to cards that
// both carry the modality switch AND use a protocol that can transmit it, and
// NEVER falls back to fallbackConfig models.
// v2.13: while STT is configured the description flips to video-only (the
// transcribe tool owns audio). buildMediaToolDef(false) is byte-identical to
// the original description; the compat const below keeps existing imports.
const buildMediaToolDef = (sttActive) => defineTool({
  name: 'analyze_media',
  description: '【视频/音频分析工具】分析本地视频/音频文件或用户上传的视频/音频，回答关于媒体内容的任何问题。传入媒体路径（或附件 id）和分析需求即可。仅当有模型卡片开启了「视频」或「音频」模态时本工具才可用；请求只会发送给开启了对应模态的卡片，其余卡片被跳过。' + (sttActive ? '【重要】音频转写（把语音变成文字）已由 transcribe 工具接管：不要用本工具处理音频（会被程序拒绝）；本工具仅处理视频分析。' : ''),
  parameters: {
    media_path: { type: 'string', description: '要分析的视频/音频文件的本地路径（绝对路径，或相对当前工作目录的路径）。与 attachment_id 二选一。' },
    attachment_id: { type: 'string', description: '上传的视频/音频文件的附件 id（形如 "sha256:..."，用户在对话中上传文件后获得）。与 media_path 二选一；同时给出时以 attachment_id 为准。' },
    question: { type: 'string', required: true, description: '你想从媒体中了解什么（分析需求）。例如"这个视频里发生了什么？"、"这段音频说了什么？"' }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        answer: { type: 'string' },
        model: { type: 'string' },
        api: { type: 'string' },
        attempts: { type: 'number' },
        usage: { type: 'object', additionalProperties: true }
      }
    },
    render: (args, value) => [{
      type: 'text',
      text: value && value.ok
        ? '## 媒体分析结果\n\n' + (value.answer || '') + '\n\n— 模型: ' + (value.model || '未知') + ' · 卡片: ' + (value.api || '未知') + ' · 尝试: ' + value.attempts + ' 次'
        : '媒体分析失败：' + (value ? (value.detail || JSON.stringify(value)) : '未知错误')
    }]
  },
  async execute(args, exec) {
    const ctx = appCtx
    const question = String(args && args.question || '').trim()
    if (!question) throw new Error('analyze_media: 缺少参数 question（你想从媒体中了解什么）')
    const signal = exec && exec.signal ? exec.signal : undefined
    const { buffer, mime, kind } = await resolveMedia(exec, args)
    const cfg = await loadConfig(ctx)
    const result = await askMedia(ctx, cfg, buffer, mime, kind, question, exec, { signal })
    const ret = {
      ok: true,
      answer: result.text || '(VLM 未返回文本内容。原始响应：' + String(JSON.stringify(result.body || {})).slice(0, 1500) + ')',
      model: result.model,
      api: result.api,
      attempts: result.attempts
    }
    if (result.usage !== undefined) {
      try { ret.usage = JSON.parse(JSON.stringify(result.usage)) } catch { /* skip non-serializable usage */ }
    }
    return ret
  }
})
// v2.13 compat: existing imports/tests use mediaToolDef; STT-off build.
const mediaToolDef = buildMediaToolDef(false)

// ---------- imggen (image generation) tool ----------
function extractImggenImages(protocol, body) {
  if (!body || typeof body !== 'object') return []
  if (protocol === 'openai-completions') {
    const out = []
    const content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content
    if (Array.isArray(content)) {
      for (const item of content) {
        if (item && item.type === 'image_url' && item.image_url && typeof item.image_url.url === 'string') {
          const url = item.image_url.url
          if (url.startsWith('data:')) {
            const m = url.match(/^data:[^;]+;base64,(.+)$/)
            if (m) out.push({ b64_json: m[1] })
          } else {
            out.push({ url })
          }
        }
      }
    }
    return out
  }
    if (protocol === 'dashscope-image') {
      const out = []
      // async task response: { output: { choices: [{ message: { content: [{ image: 'url' }] } }] } }
      const choices = body && body.output && Array.isArray(body.output.choices) ? body.output.choices : []
      for (const ch of choices) {
        const content = ch && ch.message && Array.isArray(ch.message.content) ? ch.message.content : []
        for (const item of content) {
          if (item && typeof item.image === 'string' && item.image) out.push({ url: item.image })
          if (item && typeof item.b64_json === 'string') out.push({ b64_json: item.b64_json })
        }
      }
      // fallback: { output: { results: [{ url: '...' }] } }
      const results = body && body.output && Array.isArray(body.output.results) ? body.output.results : []
      for (const r of results) {
        if (r && typeof r.url === 'string') out.push({ url: r.url })
      }
      return out
    }
  // openai-images
  if (!Array.isArray(body.data)) return []
  return body.data
    .filter((d) => d && typeof d === 'object')
    .map((d) => ({ b64_json: typeof d.b64_json === 'string' ? d.b64_json : undefined, url: typeof d.url === 'string' ? d.url : undefined }))
    .filter((d) => d.b64_json !== undefined || d.url !== undefined)
}

async function fetchImageBuffer(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return Buffer.from(await res.arrayBuffer())
  } finally {
    clearTimeout(timer)
  }
}

// ---------- ComfyUI (v2.5) : default workflow + helpers ----------
// Built-in ComfyUI default workflow in API format (node ids match the webui
// template: 3 KSampler, 4 CheckpointLoaderSimple, 5 EmptyLatentImage,
// 6/7 CLIPTextEncode positive/negative, 8 VAEDecode, 9 SaveImage).
// v2.6: custom workflows are also supported — API format (paste) or standard
// UI format (file import, converted via the server's /object_info).
const comfyDefaultWorkflow = () => ({
  '3': { class_type: 'KSampler', inputs: { seed: Math.floor(Math.random() * 1125899906842624), steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'text, watermark', clip: ['4', 1] } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI', images: ['8', 0] } }
})

// Convert a standard ComfyUI UI-format workflow ({nodes, links}) into API
// format using the server's /object_info for widget name ordering. Ported from
// the reference ComfyUI_Web_App comfyToApiFormat core (MVP: no combo coercion,
// no UI-only-node set — objectInfo existence covers custom UI-only nodes).
function comfyUiToApi(ui, objectInfo) {
  const links = Array.isArray(ui.links) ? ui.links : []
  const prompt = {}
  const findLink = (id) => links.find((l) => l && l[0] === id)
  for (const node of Array.isArray(ui.nodes) ? ui.nodes : []) {
    if (!node || typeof node !== 'object' || node.mode === 4 || node.mode === 2) continue
    if (objectInfo && !objectInfo[node.type]) continue
    const inputs = {}
    if (Array.isArray(node.inputs)) {
      for (let i = 0; i < node.inputs.length; i++) {
        const input = node.inputs[i]
        if (!input) continue
        let link = null
        if (typeof input.link === 'number') link = findLink(input.link)
        if (!link && node.id != null) link = links.find((l) => String(l[3]) === String(node.id) && l[4] === i)
        if (link && link[1] != null && link[2] != null) {
          inputs[input.name] = [String(link[1]), link[2]]
        }
      }
    }
    // Map widgets_values onto input names using object_info order.
    if (Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
      let names = []
      const def = objectInfo && objectInfo[node.type]
      if (def && def.input) {
        const all = Object.assign({}, def.input.required || {}, def.input.optional || {})
        names = Object.keys(all)
      } else {
        // fallback: names carried on the input entries (input.widget.name)
        for (const input of Array.isArray(node.inputs) ? node.inputs : []) {
          if (input && input.widget && typeof input.widget.name === 'string') {
            names.push(input.widget.name)
            if (input.widget.name === 'seed' || input.widget.name === 'noise_seed') names.push(null)
          }
        }
      }
      let wi = 0
      for (const name of names) {
        if (wi >= node.widgets_values.length) break
        if (name === null) { wi++; continue } // control_after_generate placeholder
        // linked inputs are NOT widgets: they don't consume a widgets_values slot
        if (name in inputs) continue
        let value = node.widgets_values[wi]
        // normalize 'randomize' seed placeholder to a numeric seed
        if (name === 'seed' && value === 'randomize') value = Math.floor(Math.random() * 1125899906842624)
        inputs[name] = value
        wi++
        // seed/noise_seed are immediately followed by a frontend-only
        // control_after_generate widget value that is NOT in object_info
        if (name === 'seed' || name === 'noise_seed') wi++
      }
    }
    prompt[String(node.id)] = { class_type: node.type, inputs }
  }
  const hasImageOutput = Object.values(prompt).some((n) => n && (n.class_type === 'SaveImage' || n.class_type === 'PreviewImage'))
  if (!hasImageOutput) throw new Error('工作流缺少 SaveImage / PreviewImage 输出节点，无法取回图像')
  return prompt
}

// Detect the standard node mapping from an API-format prompt.
// v2.9.14: never throws — returns missing[] instead, and adds generalized
// fallbacks (custom sampler / text encoder / latent nodes) so custom-node
// workflows still import and run with their original values.
function detectComfyMapping(api) {
  const nodes = Object.entries(api).filter(([, n]) => n && typeof n === 'object' && typeof n.class_type === 'string')
  const kid = (f) => f && f[0]
  const sampler = nodes.find(([, n]) => n.class_type === 'KSampler' || n.class_type === 'KSamplerAdvanced')
    || nodes.find(([, n]) => n && n.inputs && Array.isArray(n.inputs.positive) && Array.isArray(n.inputs.negative))
  const checkpoint = nodes.find(([, n]) => n.class_type === 'CheckpointLoaderSimple' || n.class_type === 'CheckpointLoader')
  // v2.8: UNETLoader (standalone diffusion model, e.g. ANIMA) is an alternative model loader
  const unet = nodes.find(([, n]) => n.class_type === 'UNETLoader' || n.class_type === 'UNETLoaderGGUF')
  const vae = nodes.find(([, n]) => n.class_type === 'VAELoader')
  const clip = nodes.find(([, n]) => n.class_type === 'CLIPLoader')
  const latent = nodes.find(([, n]) => n.class_type === 'EmptyLatentImage' || n.class_type === 'EmptySD3LatentImage')
    || nodes.find(([, n]) => n && n.inputs && typeof n.inputs.width === 'number' && typeof n.inputs.height === 'number')
  const missing = []
  if (!kid(sampler)) missing.push('采样器(KSampler)')
  // v2.8: a workflow needs a model loader — either Checkpoint OR UNET counts.
  if (!kid(checkpoint) && !kid(unet)) missing.push('模型加载器(Checkpoint 或 UNETLoader)')
  if (!kid(latent)) missing.push('空Latent(EmptyLatentImage)')
  let positive = kid(sampler)
  let negative = kid(sampler)
  const samplerNode = kid(sampler) ? api[kid(sampler)] : null
  if (samplerNode && samplerNode.inputs) {
    if (Array.isArray(samplerNode.inputs.positive)) positive = String(samplerNode.inputs.positive[0])
    if (Array.isArray(samplerNode.inputs.negative)) negative = String(samplerNode.inputs.negative[0])
  }
  if (!samplerNode) {
    // no sampler: fall back to TextEncode nodes (first → positive, second → negative)
    const encodes = nodes.filter(([, n]) => typeof n.class_type === 'string' && n.class_type.indexOf('TextEncode') >= 0)
    if (encodes.length > 0) positive = String(encodes[0][0])
    if (encodes.length > 1) negative = String(encodes[1][0])
  }
  // v2.8: return all detected loader ids (may be undefined). checkpoint stays as the
  // canonical key for CheckpointLoaderSimple; unet/vae/clip are new.
  // v2.9.14: missing[] carries the human-readable roles that were NOT identified
  // (injection keeps the workflow's original values for those; UI shows a warning).
  return { sampler: kid(sampler), checkpoint: kid(checkpoint), unet: kid(unet), vae: kid(vae), clip: kid(clip), latent: kid(latent), positive, negative, missing }
}

// Parse a mapping target: '6' → {node:'6', field:''}; {node,field} → normalized;
// empty/null → null. Shared by the mapping UI and the injection block.
function comfyMapTarget(v) {
  if (v == null) return null
  if (typeof v === 'string') {
    const s = v.trim()
    return s === '' ? null : { node: s, field: '' }
  }
  if (typeof v === 'object') {
    const node = String(v.node || '').trim()
    if (node === '') return null
    return { node, field: String(v.field || '').trim() }
  }
  return null
}

// Extract the API-format workflow graph from one /history entry. A history entry
// is { prompt: [queueNo, promptId, apiPrompt, extraData, outputsToExecute], ... }.
// Defensively scans for the first array element that is an object whose values
// carry class_type instead of hardcoding index 2 (structure is stable for long
// but the crawl keeps us compatible).
function comfyHistoryPromptApi(entry) {
  if (!entry || !entry.prompt || !Array.isArray(entry.prompt)) return null
  for (const item of entry.prompt) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const hasApi = Object.keys(item).some((k) => item[k] && typeof item[k] === 'object' && typeof item[k].class_type === 'string')
      if (hasApi) return { api: item, queue: typeof entry.prompt[0] === 'number' ? entry.prompt[0] : null }
    }
  }
  return null
}

// Human-readable hint for a history item / default workflow name: the positive
// prompt text (truncated) when found, otherwise the loader model name.
function comfyHistoryHint(api, mapping) {
  if (!api || typeof api !== 'object') return ''
  if (mapping && mapping.positive && api[mapping.positive] && typeof api[mapping.positive].inputs.text === 'string') {
    const s = api[mapping.positive].inputs.text.trim()
    if (s) return s.length > 40 ? s.slice(0, 40) + '…' : s
  }
  for (const key of ['checkpoint', 'unet', 'vae', 'clip']) {
    const id = mapping && mapping[key]
    const node = id && api[id]
    if (node && node.inputs) {
      for (const f of ['ckpt_name', 'unet_name', 'vae_name', 'clip_name']) {
        if (typeof node.inputs[f] === 'string' && node.inputs[f].trim()) return node.inputs[f].trim()
      }
    }
  }
  return ''
}

// Extract steps/cfg/scheduler/seed from the KSampler node's widget inputs.
// Linked inputs (arrays like ["6", 0]) → '' — can't override a linked value.
function extractComfyBasicConfig(api, mapping) {
  const empty = { steps: '', cfg: '', scheduler: '', seed: '' }
  if (!api || !mapping || !mapping.sampler || !api[mapping.sampler] || !api[mapping.sampler].inputs) return empty
  const inputs = api[mapping.sampler].inputs
  const num = (v) => typeof v === 'number' ? v : ''
  const str = (v) => typeof v === 'string' ? v : ''
  return {
    steps: num(inputs.steps),
    cfg: num(inputs.cfg),
    scheduler: str(inputs.scheduler),
    seed: num(inputs.seed)
  }
}

// Parse raw pasted/imported workflow text -> { api, mapping, format }.
async function prepareComfyWorkflow(raw, endpoint) {
  let obj = null
  try { obj = JSON.parse(raw) } catch (e) { throw new Error('工作流不是合法 JSON：' + String(e && e.message || e).slice(0, 120)) }
  if (!obj || typeof obj !== 'object') throw new Error('工作流 JSON 必须是对象')
  if (Array.isArray(obj.nodes)) {
    // standard UI format: needs /object_info from the server
    const base = String(endpoint || '').trim().replace(/\/+$/, '')
    if (!base) throw new Error('标准格式工作流需要先填写 ComfyUI 端点 URL（用于获取节点定义）')
    const r = await httpJson(base + '/object_info', 'GET', { Accept: 'application/json' }, undefined, 30000)
    if (!r.ok || !r.body || typeof r.body !== 'object') throw new Error('获取 /object_info 失败（HTTP ' + r.status + '），无法解析标准工作流')
    const api = comfyUiToApi(obj, r.body)
    return { api, mapping: detectComfyMapping(api), format: 'ui' }
  }
  // API format: { nodeId: { class_type, inputs } }
  const api = {}
  for (const [id, n] of Object.entries(obj)) {
    if (n && typeof n === 'object' && typeof n.class_type === 'string') api[id] = n
  }
  if (Object.keys(api).length === 0) throw new Error('既不是 API 格式（缺少 class_type），也不是标准格式（缺少 nodes 数组）')
  return { api, mapping: detectComfyMapping(api), format: 'api' }
}

function comfyWsUrl(base) {
  const b = String(base || '').trim()
  if (!/^https?:\/\//i.test(b)) return ''
  const ws = /^https:/i.test(b) ? 'wss' : 'ws'
  return ws + '://' + b.replace(/^https?:\/\//i, '')
}

// Read one history entry: { ok:true, images:[{filename,subfolder,type}] } when
// done; { ok:false, status:'PENDING' } while still queued/running; or
// { ok:false, status:'COMFY_ERROR', message } on execution_error.
async function comfyHistoryImages(base, headers, promptId, timeoutMs) {
  const res = await httpJson(base + '/history/' + encodeURIComponent(promptId), 'GET', headers, undefined, timeoutMs)
  if (!res.ok || !res.body || typeof res.body !== 'object') {
    return { ok: false, status: 'PENDING', message: res.message }
  }
  const entry = res.body[promptId]
  if (!entry || !entry.outputs) return { ok: false, status: 'PENDING' }
  if (entry.status && entry.status.status_str === 'error') {
    const msgs = Array.isArray(entry.status.messages) ? entry.status.messages : []
    const err = msgs.find((m) => Array.isArray(m) && m[0] === 'execution_error')
    const emsg = err && err[1] ? (err[1].exception_message || err[1].message || '') : ''
    return { ok: false, status: 'COMFY_ERROR', message: emsg || 'ComfyUI 执行错误' }
  }
  const images = []
  for (const out of Object.values(entry.outputs)) {
    if (out && Array.isArray(out.images)) {
      for (const img of out.images) {
        if (img && typeof img.filename === 'string') {
          images.push({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })
        }
      }
    }
  }
  // entry exists but produced no images yet → still queued/running
  if (images.length === 0) return { ok: false, status: 'PENDING' }
  return { ok: true, images }
}

// Wait for a prompt to finish: WebSocket acts only as a "wake up" signal (the
// single source of truth is always /history), so any WS failure silently
// degrades to pure HTTP polling. On timeout, fire-and-forget POST /interrupt.
async function comfyWaitResult(base, headers, promptId, clientId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let ws = null
  let wake = false
  let wsOk = false
  if (typeof WebSocket !== 'undefined') {
    try {
      ws = new WebSocket(comfyWsUrl(base) + '/ws?clientId=' + encodeURIComponent(clientId))
      wsOk = await new Promise((resolve) => {
        const t = setTimeout(() => { try { ws.close() } catch { /* ignore */ }; resolve(false) }, 2500)
        ws.onopen = () => { clearTimeout(t); resolve(true) }
        ws.onerror = () => { clearTimeout(t); resolve(false) }
        ws.onmessage = (ev) => {
          let msg = null
          try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return } // binary frame
          if (!msg || typeof msg !== 'object') return
          if (msg.type === 'execution_complete' || msg.type === 'execution_error' || msg.type === 'execution_interrupted') wake = true
          if (msg.type === 'executing' && msg.data && msg.data.node === null) wake = true
        }
      })
    } catch {
      wsOk = false
    }
  }
  try {
    const interval = 1500
    let nextPoll = Date.now()
    for (;;) {
      if (wake || Date.now() >= nextPoll) {
        const r = await comfyHistoryImages(base, headers, promptId, 15000)
        if (r.ok) return r
        if (r.status === 'COMFY_ERROR') return r
        wake = false
        nextPoll = Date.now() + interval
      }
      if (Date.now() >= deadline) {
        // fire-and-forget interrupt so the server doesn't keep rendering
        try { await httpJson(base + '/interrupt', 'POST', headers, {}, 5000) } catch { /* best-effort */ }
        return { ok: false, status: 'COMFY_TIMEOUT', message: 'ComfyUI 队列+渲染超时（' + Math.round(timeoutMs / 1000) + 's，已发送 /interrupt）' }
      }
      await sleep(200)
    }
  } finally {
    try { if (ws) ws.close() } catch { /* ignore */ }
  }
}

// Compose a readable submit error from the /prompt 4xx body (error + node_errors).
function comfySubmitError(res) {
  const body = res && res.body && typeof res.body === 'object' ? res.body : {}
  const parts = []
  if (body.error) {
    parts.push(body.error.message || body.error.type || 'ComfyUI 工作流验证失败')
  }
  if (body.node_errors && typeof body.node_errors === 'object') {
    for (const [nodeId, ne] of Object.entries(body.node_errors)) {
      const details = Array.isArray(ne && ne.errors) ? ne.errors.map((e) => e.details || e.message).filter(Boolean).join('; ') : ''
      parts.push('节点 ' + nodeId + ' (' + (ne.class_type || '') + '): ' + details)
    }
  }
  return parts.join('；') || String(res.message || '').slice(0, 300)
}

// v2.6: the generate_image tool description is built dynamically — ComfyUI gets
// backend-specific guidance only when it is the active provider.
const COMFY_TOOL_HINT = '\n\n【ComfyUI 专用指引】当前生图后端为 ComfyUI：① prompt 必须用英文关键词短语、逗号分隔（SD 风格），如 "a orange cat, sitting on windowsill, sunny, detailed"，不要写长句；② size 用 8 的倍数，SDXL 推荐 1024x1024（竖图 832x1216，横图 1216x832）；③ 参数 n 映射为 batch_size；④ 模型已在配置面板选定（服务器 checkpoint），无需也不能在 prompt 中指定模型。'
/**
 * v2.11.2/2.11.3: post-image-gen verify reminder mode.
 * '' = off.
 * 'analyze_image' = force the tool path (adapt off, or text-only + VLM on).
 * 'native_vision' = look at the path with the model's own vision
 *   (adapt on + model accepts images — even when VLM is on; or VLM off).
 * acceptsImages: current conversation model declares image input.
 */
function resolveVerifyReminderMode(cfg, analyzeVisible, acceptsImages) {
  const gc = (cfg && cfg.globalConfig) || {}
  if (gc.verifyReminder !== true) return ''
  const adapt = gc.dynamicMultimodalAdapt !== false
  if (adapt && acceptsImages) return 'native_vision'
  if (analyzeVisible) return 'analyze_image'
  if (acceptsImages) return 'native_vision'
  return '' // no analyze_image and no native vision: inject nothing
}

const buildImggenToolDef = (comfy) => defineTool({
  name: 'generate_image',
  description: '生成图片并保存到指定目录，返回文件路径。prompt 描述图片内容，output_dir 指定保存目录（不指定则保存到工作区 .omni-workstation/images/ 目录）。' + (comfy ? COMFY_TOOL_HINT : ''),
  parameters: {
    prompt: { type: 'string', required: true, description: '图像生成提示词：详细描述想生成的图片内容、风格、构图、色调等' },
    size: { type: 'string', description: '图片尺寸，如 1024x1024 / 1792x1024；留空用模型默认' },
    n: { type: 'number', description: '生成图片数量，默认 1' },
      reference_image: { type: 'string', description: '参考图路径（可选）。传入后以图生图模式生成。' },
    output_dir: { type: 'string', description: '保存目录，绝对路径或相对当前工作区的相对路径。不指定则保存到 .omni-workstation/images/ 目录。如项目有专门的素材目录（如 assets/、public/images/），可传入该路径。' }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        paths: { type: 'array', items: { type: 'string' } },
        model: { type: 'string' },
        attempts: { type: 'number' },
        detail: { type: 'string' },
        verifyReminder: { type: 'boolean' },
        verifyReminderMode: { type: 'string' }
      }
    },
    render: (args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '图像生成失败：' + (value && value.detail ? value.detail : JSON.stringify(value || {})) }]
      }
      var paths = value.paths || []
      var imgs = paths.map(function (p) { return '![Generated Image](' + String(p).replace(/\\/g, '/') + ')' })
      var text = '## 图像生成结果\n\n' + imgs.join('\n\n') + '\n\n— 模型: ' + (value.model || '未知') + ' · 尝试: ' + value.attempts + ' 次\n保存位置: ' + paths.join(', ')
      // v2.11.2/2.11.3: adapt on + multimodal model → native_vision even if VLM on;
      // otherwise VLM on → analyze_image; VLM off → native_vision.
      if (value.verifyReminderMode === 'analyze_image') {
        text += '\n\n⚠️ 必须立即使用 analyze_image 工具验证此图片：传入图片路径 "' + (paths[0] || '') + '" 和验证问题，检查是否符合用户需求。不符合则调整 prompt 重新生成。'
      } else if (value.verifyReminderMode === 'native_vision') {
        text += '\n\n⚠️ 必须立即视觉验证此图片：传入图片路径 "' + (paths[0] || '') + '" 和验证问题，检查是否符合用户需求。不符合则调整 prompt 重新生成。'
      }
      return [{ type: 'text', text: text }]
    }
  },
  async execute(args, exec) {
    const prompt = String(args && args.prompt || '').trim()
    if (!prompt) throw new Error('generate_image: 缺少参数 prompt（图像描述）')
    const size = args && args.size ? String(args.size).trim() : undefined
    const n = Math.max(1, Math.min(Math.floor(Number(args && args.n) || 1), 4))
    const refImage = args && args.reference_image ? String(args.reference_image).trim() : ''
    const ctx = appCtx
    const cfg = await loadConfig(ctx)
    const igc = cfg.imggenConfig || defaultImggenConfig()
    if (!isImggenConfigValid(igc)) {
      throw new Error('generate_image: 生图配置无效。请在设置页「生图」面板配置完整的 API（供应商 + 端点 + Key + 模型）。')
    }
    // v2.5: resolve output dir BEFORE any API call — never fall back to
    // process.cwd(); output must land in the program's opened workspace.
    // v2.6.1: harness leaves agent.meta.cwd empty; read the session header cwd.
    const agentCwd = sessionCwd(exec)
    const rawOut = args && args.output_dir && String(args.output_dir).trim() ? String(args.output_dir).trim() : ''
    let imgDir
    if (rawOut) {
      imgDir = /^[A-Za-z]:[\\/]/.test(rawOut) || rawOut.startsWith('\\\\') || rawOut.startsWith('/') ? rawOut : (agentCwd ? join(agentCwd, rawOut) : rawOut)
    } else if (agentCwd) {
      imgDir = join(agentCwd, '.omni-workstation', 'images')
    } else {
      throw new Error('generate_image: 无法确定输出目录（未提供 output_dir 且当前会话无工作区路径）。请显式传入 output_dir。')
    }
    mkdirSync(imgDir, { recursive: true })
    const meta = PROVIDERS[igc.provider]
    let endpoint = meta && meta.fixedUrl ? meta.endpoint : igc.endpoint
    // ComfyUI base (also used by the /view download step below); empty for other protocols
    let cfBase = ''
    const protocol = igc.protocol
    // openai 族协议要求 /v1 前缀（如 agnes-ai.cn 无 /v1 路径会被 Cloudflare 403）
    if ((protocol === 'openai-images' || protocol === 'openai-completions') && !/\/v[0-9]+$/.test(String(endpoint || ''))) {
      endpoint = endpoint + '/v1'
    }
    // default path per protocol
    const defaultPath = protocol === 'openai-completions' ? '/chat/completions' : '/images/generations'
    const apiPath = (igc.apiPath || '').trim() || defaultPath
    const url = String(endpoint || '').trim().replace(/\/+$/, '') + (apiPath.startsWith('/') ? apiPath : '/' + apiPath)
    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' }
    if (igc.apiKey) headers.Authorization = 'Bearer ' + igc.apiKey
    let body
    const attempts0 = Math.max(1, Math.min(igc.retryCount || 2, 10))
    let last = null
    if (protocol === 'dashscope-image') {
      // DashScope native API: convert URL from /compatible-mode/v1 to /api/v1/services/aigc/image-generation/generation
      const dsBaseRaw = String(endpoint || '').trim().replace(/\/+$/, '')
      // ws-*.maas.aliyuncs.com workspace 专属端点拒绝所有 /api/v1/* 原生路径（403 Endpoint.AccessDenied "Workspace endpoint access denied."）；
      // 同一 workspace key 在标准域名 dashscope.aliyuncs.com 上可用，故将 host 重写为标准域名（2026-08 实测验证）。
      const dsWsHost = /^(https?:\/\/)[^/]+\.maas\.aliyuncs\.com(?:[/?#]|$)/i.exec(dsBaseRaw)
      let dsBase = dsWsHost
        ? dsWsHost[1] + 'dashscope.aliyuncs.com/api/v1'
        : /\/compatible-mode\/v[0-9]+$/.test(dsBaseRaw)
          ? dsBaseRaw.replace(/\/compatible-mode\/v[0-9]+$/, '/api/v1')
          : /\/api\/v[0-9]+$/.test(dsBaseRaw)
            ? dsBaseRaw
            : /\/v[0-9]+$/.test(dsBaseRaw)
              ? dsBaseRaw.replace(/\/v[0-9]+$/, '/api/v1')
              : dsBaseRaw + '/api/v1'
      const dsUrl = dsBase + '/services/aigc/image-generation/generation'
      const dsHeaders = Object.assign({}, headers, { 'X-DashScope-Async': 'enable' })
      const contentParts = []
      // reference image (optional): read file -> base64 data URL, placed BEFORE the text prompt (interleave)
      if (refImage) {
        try {
          let refPath = refImage
          const cwd = sessionCwd(exec) || undefined
          if (cwd && !/^[A-Za-z]:[\\/]/.test(refPath) && !refPath.startsWith('/') && !refPath.startsWith('\\\\')) {
            refPath = join(cwd, refPath)
          }
          const rb = readFileSync(refPath)
          contentParts.push({ image: 'data:' + mimeFor(refPath) + ';base64,' + rb.toString('base64') })
        } catch (e) { /* best-effort: skip invalid reference image */ }
      }
      contentParts.push({ text: prompt })
      const isWan = String(igc.model || '').toLowerCase().startsWith('wan2.')
      // DashScope requires W*H separator; normalize any WxH/W*H/W×H from the AI
      const dsSize = parseSizePair(size)
      const dsBody = { model: igc.model, input: { messages: [{ role: 'user', content: contentParts }] }, parameters: { n: n, size: dsSize ? dsSize.width + '*' + dsSize.height : '1280*1280' } }
      // wan2.x 文生图需 enable_interleave；参考图模式亦无条件开启（与百炼参考协议一致）
      if (isWan || refImage) dsBody.parameters.enable_interleave = true
      // async task: submit, then poll /api/v1/tasks/{task_id} — budget follows user timeoutMs (default 300s≈100 polls; 600s→200 polls)
      const pollIntervalMs = 3000
      const pollBudgetMs = clampTimeout(igc.timeoutMs, 300000)
      const maxPolls = Math.max(1, Math.ceil(pollBudgetMs / pollIntervalMs))
      const pollReqTimeout = Math.min(pollBudgetMs, 60000)
      for (let attempt = 1; attempt <= attempts0; attempt++) {
        const submitRes = await httpJson(dsUrl, 'POST', dsHeaders, dsBody, clampTimeout(igc.timeoutMs, 300000))
        const taskId = submitRes.ok && submitRes.body && submitRes.body.output && submitRes.body.output.task_id
          ? submitRes.body.output.task_id
          : null
        if (!taskId) {
          last = { data: [], status: submitRes.status, message: submitRes.message }
          if (submitRes.status === 'TIMEOUT') break
          if (attempt < attempts0) await sleep(Math.min(800 * attempt, 4000))
          continue
        }
        const taskUrl = dsBase + '/tasks/' + taskId
        let pollSuccess = false, lastStatus = 'PENDING', lastErr = null, consecErr = 0
        for (let poll = 0; poll < maxPolls; poll++) {
          await sleep(pollIntervalMs)
          const pollRes = await httpJson(taskUrl, 'GET', { Accept: 'application/json', Authorization: 'Bearer ' + (igc.apiKey || '') }, null, pollReqTimeout)
          const pollBody = pollRes.body
          if (!pollRes.ok || !pollBody || typeof pollBody !== 'object') {
            // poll channel failure (HTTP error / 200 + non-JSON anti-bot page): record and fail fast after 5 consecutive
            lastErr = 'HTTP ' + pollRes.status + ': ' + String(pollRes.message || '').slice(0, 200)
            if (++consecErr >= 5) break
            continue
          }
          consecErr = 0
          const pollOutput = pollBody.output || null
          const st = pollOutput && pollOutput.task_status ? pollOutput.task_status : 'UNKNOWN'
          lastStatus = st
          if (st === 'SUCCEEDED') {
            last = { data: extractImggenImages('dashscope-image', pollRes.body), bodyModel: (pollOutput.model || igc.model) }
            pollSuccess = true
            break
          }
          if (st === 'FAILED' || st === 'CANCELED') {
            last = { data: [], status: 200, message: 'DashScope 任务 ' + st + ': ' + (pollOutput.message || '') }
            pollSuccess = true
            break
          }
        }
        if (pollSuccess) break
        if (lastErr && consecErr >= 5) {
          last = { data: [], status: 'POLL_ERROR', message: 'DashScope 任务轮询连续失败（' + consecErr + ' 次）: ' + lastErr }
        } else {
          last = { data: [], status: 'POLL_TIMEOUT', message: 'DashScope 任务轮询超时（' + Math.round(maxPolls * pollIntervalMs / 1000) + ' 秒未完成，最后状态: ' + lastStatus + '）' }
        }
        break
      }
    } else if (protocol === 'comfyui-image') {
      // ComfyUI: submit API-format workflow -> WebSocket-wake / HTTP-poll /history -> /view bytes.
      // Auth MVP: empty key = no auth; non-empty key = Bearer (proxy-level). Custom headers later.
      // A prompt is submitted at most once: retry only waits again on the SAME
      // prompt (de-dup), so a slow-but-finished task is never re-queued.
      cfBase = String(igc.endpoint || '').trim().replace(/\/+$/, '')
      const cfHeaders = { 'Content-Type': 'application/json', Accept: 'application/json', ...(igc.apiKey ? { Authorization: 'Bearer ' + igc.apiKey } : {}) }
      const cfSize = parseSizePair(size) || { width: 1024, height: 1024 }
      let lastPromptId = null
      let lastClientId = null
      let cfDetail = ''
      for (let attempt = 1; attempt <= attempts0; attempt++) {
        if (lastPromptId) {
          // already submitted: wait again on the SAME prompt, never re-POST
          const result = await comfyWaitResult(cfBase, cfHeaders, lastPromptId, lastClientId, clampTimeout(igc.timeoutMs, 600000))
          if (result.ok) {
            last = { data: result.images.map((i) => ({ comfy: i })), bodyModel: igc.model }
            cfDetail = refImage ? '（ComfyUI 默认工作流暂不支持参考图，已忽略）' : ''
          } else {
            last = { data: [], status: result.status, message: result.message }
          }
          break // wait outcome is final — do not re-submit the same prompt
        }
        // v2.7: read active workflow from comfyWorkflows[] list, inject prompt/size/seed
        // + steps/cfg/scheduler from basic config. Empty seed = random.
        let wf = comfyDefaultWorkflow()
        const awf = (cfg.comfyWorkflows || []).find((w) => w.id === cfg.activeComfyWorkflow)
        const rawWf = awf && typeof awf.workflow === 'string' && awf.workflow.trim() ? awf.workflow.trim() : ''
        if (rawWf) {
          try { wf = JSON.parse(rawWf) } catch { wf = comfyDefaultWorkflow(); cfDetail = '（自定义工作流 JSON 解析失败，已回退默认工作流）' }
        }
        const mp = (awf && awf.mapping && typeof awf.mapping === 'object')
          ? awf.mapping
          : { sampler: '3', checkpoint: '4', latent: '5', positive: '6', negative: '7' }
        const inj = (id) => wf[id] && wf[id].inputs ? wf[id].inputs : null
        let injected = false
        // v2.9.14: per-role field override — mapping value may be '6' (default
        // field) or {node, field}. Default fields: checkpoint→ckpt_name,
        // unet→unet_name, vae→vae_name, clip→clip_name, positive/negative→text.
        const setField = (role, defField) => {
          const tgt = comfyMapTarget(mp[role])
          if (!tgt) return null
          const inputs = inj(tgt.node)
          if (!inputs) return null
          const field = tgt.field || defField
          // explicit field override always writes (user takes ownership — a wrong
          // field surfaces as a honest ComfyUI validation error); otherwise only
          // touch nodes that already expose the default field key.
          if (!tgt.field && !(field in inputs)) return null
          return { inputs, field }
        }
        const writeField = (role, defField, value) => {
          const t = setField(role, defField)
          if (t) { t.inputs[t.field] = value; injected = true }
        }
        // v2.8: model name (igc.model) is injected into whichever loader node the
        // mapping points at — CheckpointLoaderSimple OR UNETLoader (independent, not if/else).
        writeField('checkpoint', 'ckpt_name', igc.model)
        writeField('unet', 'unet_name', igc.model)
        // v2.9.14: latent fields guarded — only write keys the node actually has
        // (custom latent nodes may lack batch_size; writing it would 400).
        {
          const latTgt = comfyMapTarget(mp.latent)
          const latInputs = latTgt ? inj(latTgt.node) : null
          if (latInputs) {
            let latHit = false
            if ('width' in latInputs) { latInputs.width = cfSize.width; latHit = true }
            if ('height' in latInputs) { latInputs.height = cfSize.height; latHit = true }
            if ('batch_size' in latInputs) { latInputs.batch_size = n; latHit = true }
            if (latHit) injected = true
          }
        }
        writeField('positive', 'text', prompt)
        // v2.8: VAE/CLIP only injected when the user picked a file (empty = leave workflow's own).
        if (igc.vae) writeField('vae', 'vae_name', igc.vae)
        if (igc.clip) writeField('clip', 'clip_name', igc.clip)
        // v2.9.14: sampler seed field is adaptive (KSamplerAdvanced uses noise_seed).
        {
          const smpTgt = comfyMapTarget(mp.sampler)
          const smpInputs = smpTgt ? inj(smpTgt.node) : null
          if (smpInputs) {
            const seedField = 'seed' in smpInputs ? 'seed' : 'noise_seed' in smpInputs ? 'noise_seed' : 'seed'
            if (awf && awf.seed !== '' && awf.seed != null) smpInputs[seedField] = awf.seed
            else smpInputs[seedField] = Math.floor(Math.random() * 1125899906842624)
            injected = true
            if (awf) {
              if (awf.steps !== '' && awf.steps != null) smpInputs.steps = awf.steps
              if (awf.cfg !== '' && awf.cfg != null) smpInputs.cfg = awf.cfg
              if (awf.scheduler) smpInputs.scheduler = awf.scheduler
            }
          }
        }
        if (!injected && !cfDetail) cfDetail = '（映射节点未命中，使用工作流原样参数）'
        // v2.9.15: apply custom mappings (unlimited user-defined injection points).
        // Each mapping has {nodeId, field, value} — if value is non-empty, inject it.
        // valueType controls parsing: auto/string=as-is, float/integer=Number, option=as-is.
        if (awf && Array.isArray(awf.customMappings)) {
          for (const cm of awf.customMappings) {
            if (!cm || !cm.nodeId || !cm.field) continue
            const node = wf[cm.nodeId]
            if (!node || !node.inputs) continue
            const val = cm.value
            if (val === '' || val == null) continue // empty = use workflow default
            if (cm.valueType === 'float' || cm.valueType === 'integer') {
              const num = Number(val)
              if (Number.isFinite(num)) { node.inputs[cm.field] = num; injected = true }
            } else {
              node.inputs[cm.field] = val
              injected = true
            }
          }
        }
        const clientId = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'dsh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
        // v2.9.15: if the workflow was imported as UI format, the original UI-format
        // JSON is stored in awf.uiWorkflow. Include it in extra_data.extra_pnginfo.workflow
        // so custom nodes (WidgetToString, Image Saver Metadata, etc.) that access
        // UI-format metadata can run. If no UI format (API-format import), disable
        // embed_workflow on all nodes to prevent KeyError on standard nodes.
        let cfExtraData = null
        if (awf && typeof awf.uiWorkflow === 'string' && awf.uiWorkflow.trim()) {
          try { cfExtraData = { extra_pnginfo: { workflow: JSON.parse(awf.uiWorkflow), prompt: wf } } } catch { cfExtraData = null }
        }
        if (!cfExtraData) {
          for (const node of Object.values(wf)) {
            if (node && node.inputs && 'embed_workflow' in node.inputs) node.inputs.embed_workflow = false
          }
        }
        const submitBody = cfExtraData
          ? { prompt: wf, client_id: clientId, extra_data: cfExtraData }
          : { prompt: wf, client_id: clientId }
        const submitRes = await httpJson(cfBase + '/prompt', 'POST', cfHeaders, submitBody, clampTimeout(igc.timeoutMs, 300000))
        const promptId = submitRes.ok && submitRes.body && submitRes.body.prompt_id ? submitRes.body.prompt_id : null
        if (!promptId) {
          last = { data: [], status: submitRes.status, message: comfySubmitError(submitRes) }
          if (submitRes.status === 'TIMEOUT') break
          // retry only transient submit failures (network / 5xx); 4xx (validation,
          // auth, missing workflow node) is permanent — fail fast without re-submitting
          const transient = submitRes.status === 'NET' || (typeof submitRes.status === 'number' && submitRes.status >= 500)
          if (!transient) break
          if (attempt < attempts0) await sleep(Math.min(800 * attempt, 4000))
          continue
        }
        lastPromptId = promptId
        lastClientId = clientId
        const result = await comfyWaitResult(cfBase, cfHeaders, promptId, clientId, clampTimeout(igc.timeoutMs, 600000))
        if (result.ok) {
          last = { data: result.images.map((i) => ({ comfy: i })), bodyModel: igc.model }
          cfDetail = refImage ? '（ComfyUI 默认工作流暂不支持参考图，已忽略）' : ''
        } else {
          last = { data: [], status: result.status, message: result.message }
        }
        break
      }
      if (cfDetail) last = Object.assign({}, last, { message: (last.message || '') + cfDetail })
    } else if (protocol === 'openai-completions') {
      body = { model: igc.model, messages: [{ role: 'user', content: prompt }], modalities: ['text', 'image'], stream: false }
      for (let attempt = 1; attempt <= attempts0; attempt++) {
        const res = await httpJson(url, 'POST', headers, body, clampTimeout(igc.timeoutMs, 300000))
        if (res.ok && res.body) { last = { data: extractImggenImages(protocol, res.body), bodyModel: res.body.model }; break }
        last = { data: [], status: res.status, message: res.message }
        if (res.status === 'TIMEOUT') break
        if (attempt < attempts0) await sleep(Math.min(800 * attempt, 4000))
      }
    } else {
      body = { model: igc.model, prompt, n }
      // OpenAI family wants WxH separator; normalize any WxH/W*H/W×H from the AI
      if (size) { const osz = parseSizePair(size); body.size = osz ? osz.width + 'x' + osz.height : size }
      if (igc.responseFormat === 'b64_json' || igc.responseFormat === 'url') body.response_format = igc.responseFormat
      for (let attempt = 1; attempt <= attempts0; attempt++) {
        const res = await httpJson(url, 'POST', headers, body, clampTimeout(igc.timeoutMs, 300000))
        if (res.ok && res.body) { last = { data: extractImggenImages(protocol, res.body), bodyModel: res.body.model }; break }
        last = { data: [], status: res.status, message: res.message }
        if (res.status === 'TIMEOUT') break
        if (attempt < attempts0) await sleep(Math.min(800 * attempt, 4000))
      }
    }
    if (!last || !last.data || last.data.length === 0) {
      throw new Error('generate_image: 生图请求失败' + (last && last.status ? '（HTTP ' + last.status + ': ' + String(last.message).slice(0, 200) + '）' : ''))
    }
    // resolve raw image buffers: b64_json → base64; url → download; comfy → /view
    // imgDir was resolved before the API call (v2.5: workspace enforcement).
    mkdirSync(imgDir, { recursive: true })
    const paths = []
    for (let i = 0; i < last.data.length; i++) {
      const item = last.data[i]
      let buf = null
      let fileName = 'img_' + Date.now().toString(36) + '_' + i + '.png'
      if (item.b64_json) {
        buf = Buffer.from(item.b64_json, 'base64')
      } else if (item.url) {
        buf = await fetchImageBuffer(item.url, clampTimeout(igc.timeoutMs, 300000))
      } else if (item.comfy) {
        // ComfyUI: fetch bytes via /view?filename=&subfolder=&type=
        const c = item.comfy
        const vurl = cfBase + '/view?filename=' + encodeURIComponent(c.filename) + '&subfolder=' + encodeURIComponent(c.subfolder || '') + '&type=' + encodeURIComponent(c.type || 'output')
        buf = await fetchImageBuffer(vurl, clampTimeout(igc.timeoutMs, 300000))
        const dot = String(c.filename || '').lastIndexOf('.')
        fileName = 'img_' + Date.now().toString(36) + '_' + i + (dot >= 0 ? String(c.filename).slice(dot) : '.png')
      }
      if (!buf || buf.length === 0) continue
      writeFileSync(join(imgDir, fileName), buf)
      paths.push(join(imgDir, fileName))
    }
    if (paths.length === 0) throw new Error('generate_image: 未能从响应中解析出图像数据')
    var reminderMode = resolveVerifyReminderMode(cfg, toolVisible, lastDynamicAdapt && lastSourceAcceptsImages)
    return { ok: true, paths, model: (last.bodyModel || igc.model || ''), attempts: attempts0, verifyReminder: reminderMode !== '', verifyReminderMode: reminderMode }
  }
})

// ---------- video generation (v2.8): submit -> poll -> download ----------
async function runVideoGeneration(cfg, args, exec) {
  const protocol = cfg.protocol
  // resolve optional first-frame image (i2v): http(s) URL passes through;
  // local path is read into base64. t2v passes null.
  let image = null
  const rawImage = args.image ? String(args.image).trim() : ''
  if (rawImage) {
    if (/^https?:\/\//i.test(rawImage)) {
      image = { kind: 'url', value: rawImage }
    } else {
      let p = rawImage
      const cwd = sessionCwd(exec)
      if (cwd && !/^[A-Za-z]:[\\/]/.test(p) && !p.startsWith('/') && !p.startsWith('\\\\')) p = join(cwd, p)
      try {
        const buf = readFileSync(p)
        const mime = sniffMediaType(new Uint8Array(buf)) || mimeFor(p)
        image = { kind: 'b64', value: buf.toString('base64'), mime }
      } catch (e) {
        throw new Error('generate_video: 无法读取首帧图片 ' + rawImage + '：' + (e && e.message || e))
      }
    }
  }
  // v2.11.1: custom-adapter path — AI-authored submit/poll contract
  if (protocol === CUSTOM_ADAPTER_PROTOCOL) {
    const imageUrl = image ? (image.kind === 'url' ? image.value : (image.kind === 'dataUrl' ? image.value : 'data:' + (image.mime || 'image/png') + ';base64,' + image.value)) : null
    return runCustomAdapterVideo(cfg, Object.assign({}, args, { _imageUrl: imageUrl }), {
      httpJson,
      fetchImageBuffer,
      sessionCwd,
      clampTimeout,
      join,
      mkdirSync,
      writeFileSync,
      exec
    })
  }
  // v2.12: auto-upload local reference_video to DashScope OSS for videoedit/r2v
  const rawRefVideo = args.reference_video ? String(args.reference_video).trim() : ''
  if (rawRefVideo && !/^https?:\/\//i.test(rawRefVideo) && !rawRefVideo.startsWith('oss://')) {
    // local file path — resolve relative to session cwd
    let refPath = rawRefVideo
    const cwd2 = sessionCwd(exec)
    if (cwd2 && !/^[A-Za-z]:[\\/]/.test(refPath) && !refPath.startsWith('/') && !refPath.startsWith('\\\\')) {
      refPath = join(cwd2, refPath)
    }
    // only upload for dashscope-video protocol (other protocols may not support oss://)
    if (cfg.protocol === 'dashscope-video') {
      const ossUrl = await dashscopeUploadFile(cfg, refPath)
      // tool args are frozen/read-only in the harness — shallow copy before mutating
      args = Object.assign({}, args, { reference_video: ossUrl })
    }
  }
  const built = buildVideoSubmit(cfg, args, image)
  const i2v = built.i2v === true
  const attempts0 = Math.max(1, Math.min(cfg.retryCount || 1, 5))
  let taskId = ''
  let lastErr = null
  for (let attempt = 1; attempt <= attempts0; attempt++) {
    const res = await httpJson(built.url, 'POST', built.headers, built.body, clampTimeout(cfg.timeoutMs, 600000))
    if (res.ok && res.body) {
      taskId = extractVideoTaskId(protocol, cfg, res.body)
      if (taskId) break
      lastErr = '提交成功但未返回任务 ID：' + String(res.message || '').slice(0, 200)
    } else {
      lastErr = 'HTTP ' + res.status + ': ' + String(res.message || '').slice(0, 200)
    }
    if (res.status === 'TIMEOUT') break
    if (attempt < attempts0) await sleep(Math.min(800 * attempt, 4000))
  }
  if (!taskId) throw new Error('generate_video: 视频任务提交失败' + (lastErr ? '（' + lastErr + '）' : ''))
  // poll until done (budget = user timeoutMs), fail fast after 5 consecutive errors
  const pollIntervalMs = Math.max(1000, Math.floor(Number(cfg.pollIntervalMs) || 5000))
  const pollBudgetMs = clampTimeout(cfg.timeoutMs, 600000)
  const maxPolls = Math.max(1, Math.ceil(pollBudgetMs / pollIntervalMs))
  let consecErr = 0
  let lastStatus = ''
  let lastPollErr = ''
  for (let poll = 0; poll < maxPolls; poll++) {
    await sleep(pollIntervalMs)
    let st
    try {
      st = await pollVideoOnce(protocol, cfg, taskId, i2v)
    } catch (e) {
      st = { status: 'error', message: String(e && e.message || e) }
    }
    if (st.status === 'error') {
      consecErr++
      lastPollErr = st.message
      if (consecErr >= 5) throw new Error('generate_video: 任务轮询连续失败（' + consecErr + ' 次）: ' + lastPollErr)
      continue
    }
    consecErr = 0
    if (st.status === 'done') {
      let url = st.url || ''
      if (protocol === 'minimax-video' && st.fileId) url = await minimaxResolveUrl(cfg, st.fileId)
      // Agnes V2.0（实测）：轮询完成后仅返回 video_id，需再查 /agnesapi?video_id=
      // 拿真实 mp4 下载地址；Sora 兼容中转站走 {pollPath}/{taskId}/content。
      if (!url && protocol === 'openai-videos') {
        const isAgnes = cfg.provider === 'agnes' || cfg.provider === 'agnes-cn'
        if (isAgnes && st.videoId) {
          const agnesBase = String(videoBase(cfg)).replace(/\/v[0-9]+$/, '')
          const agnesHeaders = { Accept: 'application/json', ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {}) }
          const metaRes = await httpJson(agnesBase + '/agnesapi?video_id=' + encodeURIComponent(st.videoId), 'GET', agnesHeaders, null, 60000)
          url = (metaRes && metaRes.body && metaRes.body.url) || ''
          if (!url) throw new Error('generate_video: Agnes 任务完成但无法从 /agnesapi 解析视频 URL')
        } else {
          const p = String(cfg.pollPath || '/videos').trim()
          url = videoBase(cfg) + (p.startsWith('/') ? p : '/' + p) + '/' + encodeURIComponent(taskId) + '/content'
        }
      }
      if (!url) throw new Error('generate_video: 任务完成但无法解析视频 URL')
      const buf = await fetchImageBuffer(url, clampTimeout(cfg.timeoutMs, 600000))
      if (!buf || buf.length === 0) throw new Error('generate_video: 视频下载为空')
      const agentCwd = sessionCwd(exec)
      const rawOut = args.output_dir && String(args.output_dir).trim() ? String(args.output_dir).trim() : ''
      let vDir
      if (rawOut) vDir = /^[A-Za-z]:[\\/]/.test(rawOut) || rawOut.startsWith('\\\\') || rawOut.startsWith('/') ? rawOut : (agentCwd ? join(agentCwd, rawOut) : rawOut)
      else if (agentCwd) vDir = join(agentCwd, '.omni-workstation', 'videos')
      else throw new Error('generate_video: 无法确定输出目录（未提供 output_dir 且当前会话无工作区路径）。请显式传入 output_dir。')
      mkdirSync(vDir, { recursive: true })
      const fileName = 'video_' + Date.now().toString(36) + '.mp4'
      const full = join(vDir, fileName)
      writeFileSync(full, buf)
      return { ok: true, path: full, url, model: cfg.model || '', protocol, seconds: Math.max(1, Math.min(Math.floor(Number(args.seconds) || cfg.seconds || 5), 30)), attempts: attempts0 }
    }
    if (st.status === 'failed') throw new Error('generate_video: 视频任务失败：' + (st.message || '未知原因'))
    lastStatus = st.status
  }
  throw new Error('generate_video: 视频任务轮询超时（' + Math.round(maxPolls * pollIntervalMs / 1000) + ' 秒未完成，最后状态: ' + lastStatus + '）')
}

async function runMimoTts(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runMimoTts: 缺少参数 text（要合成的文本）')
  const model = vc.model || 'mimo-v2.5-tts'
  const style = String(args && args.style || vc.styleInstruction || '').trim()
  const messages = []
  if (model === 'mimo-v2.5-tts-voicedesign') {
    const desc = String(args && args.voice || style || '').trim()
    if (!desc) throw new Error('runMimoTts: voicedesign 模型需要音色描述（通过 voice 参数或 styleInstruction 配置）')
    messages.push({ role: 'user', content: desc })
  } else {
    messages.push({ role: 'user', content: style })
  }
  messages.push({ role: 'assistant', content: text })
  const audio = { format: 'wav' }
  if (model === 'mimo-v2.5-tts') {
    audio.voice = vc.voiceId || 'mimo_default'
  } else if (model === 'mimo-v2.5-tts-voicedesign') {
    audio.optimize_text_preview = vc.optimizeText === true
  } else if (model === 'mimo-v2.5-tts-voiceclone') {
    const samplePath = String(args && args.voice_sample_path || vc.voiceSamplePath || '').trim()
    if (!samplePath) throw new Error('runMimoTts: voiceclone 模型需要参考音频文件路径（voice_sample_path 参数）')
    const { readFileSync } = await import('node:fs')
    const { extname } = await import('node:path')
    const buf = readFileSync(samplePath)
    const ext = extname(samplePath).toLowerCase()
    const mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.wav' ? 'audio/wav' : 'audio/mpeg'
    const b64 = buf.toString('base64')
    if (b64.length > 10 * 1024 * 1024) throw new Error('runMimoTts: 参考音频文件过大（base64 后超过 10MB 限制）')
    audio.voice = 'data:' + mime + ';base64,' + b64
  }
  const endpoint = (vc.endpoint || 'https://api.xiaomimimo.com/v1').replace(/\/+$/, '')
  const url = endpoint + '/chat/completions'
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + vc.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model, messages, audio, stream: false }),
      signal: controller.signal
    })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runMimoTts: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runMimoTts: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const body = await resp.json()
  const audioData = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.audio && body.choices[0].message.audio.data
  if (!audioData) throw new Error('runMimoTts: MiMo API 未返回音频数据')
  const wavBuffer = Buffer.from(audioData, 'base64')
  if (!wavBuffer || wavBuffer.length === 0) throw new Error('runMimoTts: base64 解码后为空')
  const ts = Date.now().toString(36)
  const fileName = 'voice_' + ts + '.wav'
  const dir = resolveTtsOutputDir(args, exec, 'runMimoTts')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, fileName)
  writeFileSync(path, wavBuffer)
  return { ok: true, path, model, format: 'wav' }
}

// v2.9.3: minimax synthesis engine — POST /v1/t2a_v2, hex→mp3. Region-aware.
// t2a_v2 is mp3-only; the panel outputFormat selector is silently ignored under minimax.
function minimaxBase(region) {
  return region === 'global' ? 'https://api.minimax.io' : 'https://api.minimaxi.com'
}
async function runMinimaxTts(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runMinimaxTts: 缺少参数 text（要合成的文本）')
  const model = vc.model || 'speech-2.8-hd'
  const voiceId = String(args && args.voice || vc.voiceId || '').trim()
  if (!voiceId) throw new Error('runMinimaxTts: 缺少 voice_id（预置或克隆音色 id）')
  const region = vc.region === 'global' ? 'global' : 'cn'
  const url = minimaxBase(region).replace(/\/+$/, '') + '/v1/t2a_v2'
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  const voiceSetting = { voice_id: voiceId }
  const audioSetting = { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 }
  let resp
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + vc.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, text, stream: false, output_format: 'hex', language_boost: 'auto', voice_setting: voiceSetting, audio_setting: audioSetting }),
      signal: controller.signal
    })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runMinimaxTts: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runMinimaxTts: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const body = await resp.json()
  const audioHex = body && body.data && body.data.audio
  if (!audioHex || typeof audioHex !== 'string') throw new Error('runMinimaxTts: MiniMax t2a_v2 未返回音频数据')
  let mp3Buffer
  try { mp3Buffer = Buffer.from(audioHex, 'hex') } catch (e) { throw new Error('runMinimaxTts: hex 解码失败 — ' + String(e && e.message || e)) }
  if (!mp3Buffer || mp3Buffer.length === 0) throw new Error('runMinimaxTts: hex 解码后为空')
  const dir = resolveTtsOutputDir(args, exec, 'runMinimaxTts')
  mkdirSync(dir, { recursive: true })
  const ts = Date.now().toString(36)
  const fileName = 'voice_' + ts + '.mp3'
  const path = join(dir, fileName)
  writeFileSync(path, mp3Buffer)
  return { ok: true, path, model, format: 'mp3' }
}

// v2.9.3: minimax two-step clone — multipart /v1/files/upload → file_id → /v1/voice_clone.
// Reused by the /omni/minimax/clone route (panel) and the clone_voice tool.
// Uses native fetch+FormData+Blob (httpJson is JSON-only and cannot do multipart).
async function doMinimaxClone(vc, refPath, voiceId, text, model) {
  const region = vc.region === 'global' ? 'global' : 'cn'
  const base = minimaxBase(region).replace(/\/+$/, '')
  const auth = 'Bearer ' + vc.apiKey
  const buf = readFileSync(refPath)
  const fname = String(refPath.replace(/^.*[\\/]/, '') || 'clone_input.wav')
  const fd = new FormData()
  fd.append('purpose', 'voice_clone')
  fd.append('file', new Blob([buf]), fname)
  let up
  try {
    up = await fetch(base + '/v1/files/upload', { method: 'POST', headers: { 'Authorization': auth }, body: fd })
  } catch (e) {
    throw new Error('doMinimaxClone: 上传请求失败 — ' + String(e && e.message || e))
  }
  if (!up.ok) {
    const t = await up.text().catch(() => '')
    throw new Error('doMinimaxClone: 上传 HTTP ' + up.status + ' — ' + t.slice(0, 200))
  }
  const upBody = await up.json()
  const fileId = upBody && upBody.file && upBody.file.file_id
  if (!fileId) throw new Error('doMinimaxClone: 上传未返回 file_id')
  const cloneBody = {
    file_id: fileId,
    voice_id: voiceId,
    model: model || vc.model || 'speech-2.8-hd',
    need_noise_reduction: false,
    need_volume_normalization: true,
    aigc_watermark: false
  }
  if (text) cloneBody.text = text
  let cl
  try {
    cl = await fetch(base + '/v1/voice_clone', { method: 'POST', headers: { 'Authorization': auth, 'Content-Type': 'application/json' }, body: JSON.stringify(cloneBody) })
  } catch (e) {
    throw new Error('doMinimaxClone: 克隆请求失败 — ' + String(e && e.message || e))
  }
  if (!cl.ok) {
    const t = await cl.text().catch(() => '')
    throw new Error('doMinimaxClone: 克隆 HTTP ' + cl.status + ' — ' + t.slice(0, 200))
  }
  const clBody = await cl.json()
  return { voice_id: voiceId, file_id: fileId, demo_audio: (clBody && clBody.demo_audio) || null, raw: clBody }
}

// v2.9.13: 复刻音色判定（供 speak 自动切 ICL）— speaker 精确命中预设 speakerId；
// 未命中但以 S_ 前缀开头（AI 克隆后未写入预设的直接合成）→ 活动预设兜底。
// 返回匹配的 doubaoClonePreset（含复刻区独立协议/凭据），未命中返回 null。
function resolveDoubaoClonePreset(speaker, cfg) {
  const presets = Array.isArray(cfg && cfg.doubaoClonePresets) ? cfg.doubaoClonePresets : []
  if (!speaker || presets.length === 0) return null
  const hit = presets.find((p) => p && p.speakerId && p.speakerId === speaker)
  if (hit) return hit
  if (/^S_/i.test(speaker)) return presets.find((p) => p && p.id === cfg.activeDoubaoClonePreset) || presets[0] || null
  return null
}

// v2.9.8: doubao TTS — POST /api/v3/tts/unidirectional, chunked JSON → base64 → mp3.
// Auth: X-Api-App-Key(appId) + X-Api-Access-Key(accessKey) or X-Api-Key(apiKey).
// Response is chunked: each line is JSON with base64 audio segment in .data.
async function runDoubaoTts(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runDoubaoTts: 缺少参数 text')
  const speaker = String(args && args.voice || vc.voiceId || '').trim()
  if (!speaker) throw new Error('runDoubaoTts: 缺少 speaker（预置或克隆音色 id）')
  const model = vc.model || 'seed-tts-2.0'
  const apiVer = vc.apiVersion || 'v1'
  // v2.9.13: V1 (旧版控制台) TTS 合成鉴权按官方文档 — X-Api-App-Id + X-Api-Access-Key +
  // X-Api-Resource-Id + X-Api-Request-Id（Authorization: Bearer 仅用于 mega_tts 克隆接口，合成不用）。
  // V3 (新版控制台) — X-Api-App-Key + X-Api-Access-Key 或 X-Api-Key。
  const headers = { 'Content-Type': 'application/json' }
  if (apiVer === 'v1') {
    const appId = vc.appId || ''
    const accessToken = vc.accessKey || ''
    if (!appId || !accessToken) {
      throw new Error('runDoubaoTts: V1 协议缺少 App ID 或 Access Token（请在语音面板上方生成语音配置区填写）')
    }
    headers['X-Api-App-Id'] = appId
    headers['X-Api-Access-Key'] = accessToken
    headers['X-Api-Resource-Id'] = model
    headers['X-Api-Request-Id'] = 'omni_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
  } else {
    // v2.9.13: V3 (新版控制台) — apiKey(KEY) 优先；无 KEY 时回退 appId/accessKey（兼容旧配置）
    if (vc.apiKey) headers['X-Api-Key'] = vc.apiKey
    else {
      if (vc.appId) headers['X-Api-App-Key'] = vc.appId
      if (vc.accessKey) headers['X-Api-Access-Key'] = vc.accessKey
    }
    headers['X-Api-Resource-Id'] = model
  }
  const additionsObj = {}
  if (args.style) {
    if (model.startsWith('seed-icl-2')) additionsObj.use_tag_parser = true
    else if (model.startsWith('seed-tts-2')) additionsObj.context_texts = [args.style]
  }
  const body = JSON.stringify({
    user: { uid: 'omni_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) },
    req_params: { text, speaker, audio_params: { format: 'mp3', sample_rate: 24000 }, additions: JSON.stringify(additionsObj) }
  })
  const url = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(url, { method: 'POST', headers, body, signal: controller.signal })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runDoubaoTts: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runDoubaoTts: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let base64AudioData = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      let lineData = line.trim()
      if (lineData.startsWith('data:')) lineData = lineData.slice(5).trim()
      if (!lineData) continue
      try {
        const jsonObj = JSON.parse(lineData)
        if (jsonObj.code && jsonObj.code !== 0 && jsonObj.code !== 20000000)
          throw new Error('runDoubaoTts: API error code ' + jsonObj.code + ' — ' + (jsonObj.message || ''))
        if (jsonObj.data) base64AudioData += jsonObj.data
      } catch (e) {
        if (e.message && e.message.startsWith('runDoubaoTts:')) throw e
      }
    }
  }
  if (buffer.trim()) {
    let lineData = buffer.trim()
    if (lineData.startsWith('data:')) lineData = lineData.slice(5).trim()
    try { const jsonObj = JSON.parse(lineData); if (jsonObj.data) base64AudioData += jsonObj.data } catch { /* skip */ }
  }
  if (!base64AudioData) throw new Error('runDoubaoTts: 未收到音频数据')
  const audioBuffer = Buffer.from(base64AudioData, 'base64')
  if (!audioBuffer || audioBuffer.length === 0) throw new Error('runDoubaoTts: base64 解码后为空')
  const dir = resolveTtsOutputDir(args, exec, 'runDoubaoTts')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'voice_' + Date.now().toString(36) + '.mp3')
  writeFileSync(path, audioBuffer)
  return { ok: true, path, model, format: 'mp3' }
}

// v2.9.11: doubao voice clone — supports both V1 (旧版) and V3 (新版) API
// V1: /api/v1/mega_tts/audio/upload, Authorization: Bearer; <token> + Resource-Id
// V3: /api/v3/tts/voice_clone, X-Api-App-Key + X-Api-Access-Key + X-Api-Request-Id
async function doDoubaoClone(vc, refPath, speakerId, text, cloneModel, apiVersion) {
  const accessToken = vc.accessKey || vc.apiKey || ''
  const appId = vc.appId || ''
  const apiVer = apiVersion || 'v1'
  const resourceId = cloneModel || 'seed-icl-2.0'
  const modelType = resourceId === 'seed-icl-1.0' ? 1 : 4
  const buf = readFileSync(refPath)
  const ext = String(refPath.replace(/^.*\./, '') || '').toLowerCase()
  const format = ext === 'mp3' ? 'mp3' : ext === 'wav' ? 'wav' : ext === 'm4a' ? 'm4a' : ext === 'ogg' ? 'ogg' : ext === 'aac' ? 'aac' : 'mp3'
  const b64 = buf.toString('base64')
  // v2.9.11: V3 API (新版控制台) — X-Api-App-Key + X-Api-Access-Key + X-Api-Request-Id
  if (apiVer === 'v3') {
    const v3Headers = { 'Content-Type': 'application/json' }
    if (appId) v3Headers['X-Api-App-Key'] = appId
    if (accessToken) v3Headers['X-Api-Access-Key'] = accessToken
    else if (vc.apiKey) v3Headers['X-Api-Key'] = vc.apiKey
    v3Headers['X-Api-Request-Id'] = 'omni_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
    const v3Body = { speaker_id: 'custom_speaker_id', custom_speaker_id: speakerId, audio: { data: b64, format } }
    if (text) v3Body.text = text
    let v3Resp
    try { v3Resp = await fetch('https://openspeech.bytedance.com/api/v3/tts/voice_clone', { method: 'POST', headers: v3Headers, body: JSON.stringify(v3Body) }) }
    catch (e) { throw new Error('doDoubaoClone: V3 上传请求失败 — ' + String(e && e.message || e)) }
    if (!v3Resp.ok) { const t = await v3Resp.text().catch(() => ''); throw new Error('doDoubaoClone: V3 HTTP ' + v3Resp.status + ' — ' + t.slice(0, 200)) }
    // V3 poll via /api/v3/tts/get_voice
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 3000))
      let sr
      try { sr = await fetch('https://openspeech.bytedance.com/api/v3/tts/get_voice', { method: 'POST', headers: v3Headers, body: JSON.stringify({ speaker_id: 'custom_speaker_id', custom_speaker_id: speakerId }) }) }
      catch { continue }
      if (!sr.ok) continue
      const sResult = await sr.json()
      if (sResult.code && sResult.code !== 0 && sResult.code !== 20000000) continue
      const status = sResult.status
      if (status === 2 || status === 4) return { speaker_id: speakerId, status, demo_audio: sResult.demo_audio || null, raw: sResult }
      if (status === 3) throw new Error('doDoubaoClone: V3 训练失败（status=3）')
    }
    return { speaker_id: speakerId, status: 1, demo_audio: null, raw: { note: 'V3 training timeout' } }
  }
  // V1 API (旧版控制台) — Authorization: Bearer; <token> + Resource-Id
  const headers = { 'Authorization': 'Bearer; ' + accessToken, 'Resource-Id': resourceId, 'Content-Type': 'application/json' }
  const cloneBody = { appid: appId, speaker_id: speakerId, audios: [{ audio_bytes: b64, audio_format: format }], source: 2, model_type: modelType, language: 0 }
  if (text) cloneBody.text = text
  let resp
  try {
    resp = await fetch('https://openspeech.bytedance.com/api/v1/mega_tts/audio/upload', { method: 'POST', headers, body: JSON.stringify(cloneBody) })
  } catch (e) {
    throw new Error('doDoubaoClone: 上传请求失败 — ' + String(e && e.message || e))
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => '')
    throw new Error('doDoubaoClone: HTTP ' + resp.status + ' — ' + t.slice(0, 200))
  }
  const cloneResult = await resp.json()
  if (!cloneResult.BaseResp || cloneResult.BaseResp.StatusCode !== 0) {
    const code = (cloneResult.BaseResp && cloneResult.BaseResp.StatusCode) || 'N/A'
    const msg = (cloneResult.BaseResp && cloneResult.BaseResp.StatusMessage) || '未知错误'
    throw new Error('doDoubaoClone: 训练提交失败 (code=' + code + ') — ' + msg)
  }
  // Poll status via V1 API (sync, up to 120s, 3s interval)
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 3000))
    let sr
    try {
      sr = await fetch('https://openspeech.bytedance.com/api/v1/mega_tts/status', { method: 'POST', headers, body: JSON.stringify({ appid: appId, speaker_id: speakerId }) })
    } catch { continue }
    if (!sr.ok) continue
    const sResult = await sr.json()
    if (sResult.BaseResp && sResult.BaseResp.StatusCode === 0) {
      const status = sResult.status
      if (status === 2 || status === 4) return { speaker_id: speakerId, status, demo_audio: null, raw: sResult }
      if (status === 3) throw new Error('doDoubaoClone: 训练失败（status=3）')
    }
  }
  return { speaker_id: speakerId, status: 1, demo_audio: null, raw: { note: 'training timeout, poll again later' } }
}

// v2.10: IndexTTS synthesis — POST /api/v1/tts/tasks, payload from Siren-Voice indextts_logic.js:252-346.
// Auth: Authorization: Bearer (only if apiKey non-empty, keyRequired=false).
// Response: blob → wav artifact in sessionCwd.
async function runIndexTts(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runIndexTts: 缺少参数 text（要合成的文本）')
  const voiceId = String(args && args.voice || vc.voiceId || '').trim()
  if (!voiceId) throw new Error('runIndexTts: 缺少参考音色（voice 或面板 voiceId）')
  const style = String(args && args.style || vc.styleInstruction || '').trim()
  const meta = VOICE_PROVIDERS['indextts']
  const endpoint = (meta && meta.fixedUrl ? meta.endpoint : vc.endpoint).replace(/\/+$/, '')
  if (!endpoint) throw new Error('runIndexTts: 未配置 endpoint')
  const payload = {
    text,
    prompt_audio: voiceId,
    clean_text: true,
    emo_control_method: 0,
    emo_ref_path: null,
    emo_text: null,
    emo_vec: null,
    emo_weight: 0.65,
    emo_random: false,
    do_sample: true,
    max_text_tokens_per_segment: 120,
    top_p: 0.8,
    top_k: 30,
    temperature: 0.8,
    length_penalty: 0.0,
    num_beams: 3,
    repetition_penalty: 10.0,
    max_mel_tokens: 1500
  }
  if (style) {
    payload.emo_control_method = 3
    payload.emo_text = style
  }
  const headers = { 'Content-Type': 'application/json' }
  if (vc.apiKey) headers['Authorization'] = 'Bearer ' + vc.apiKey
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(endpoint + '/api/v1/tts/tasks', { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runIndexTts: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runIndexTts: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const blob = await resp.blob()
  if (!blob || blob.size === 0) throw new Error('runIndexTts: 返回了空音频')
  const buf = Buffer.from(await blob.arrayBuffer())
  const dir = resolveTtsOutputDir(args, exec, 'runIndexTts')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'voice_' + Date.now().toString(36) + '.wav')
  writeFileSync(path, buf)
  return { ok: true, path, model: 'indextts', format: 'wav' }
}

// v2.10: IndexTTS clone — POST /api/v1/upload (multipart FormData, field "file").
// Uploads reference audio to backend → returns voice name for reuse in speak(voice=...).
// Auth: Authorization: Bearer (only if apiKey non-empty). Uses native fetch+FormData+Blob.
async function doIndexTtsClone(vc, refPath, exec) {
  const meta = VOICE_PROVIDERS['indextts']
  const endpoint = (meta && meta.fixedUrl ? meta.endpoint : vc.endpoint).replace(/\/+$/, '')
  if (!endpoint) throw new Error('doIndexTtsClone: 未配置 endpoint')
  const buf = readFileSync(refPath)
  const fname = String(refPath.replace(/^.*[\\/]/, '') || 'clone_input.wav')
  const fd = new FormData()
  fd.append('file', new Blob([buf]), fname)
  const headers = {}
  if (vc.apiKey) headers['Authorization'] = 'Bearer ' + vc.apiKey
  let resp
  try {
    resp = await fetch(endpoint + '/api/v1/upload', { method: 'POST', headers, body: fd })
  } catch (e) {
    throw new Error('doIndexTtsClone: 上传请求失败 — ' + String(e && e.message || e))
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => '')
    throw new Error('doIndexTtsClone: HTTP ' + resp.status + ' — ' + t.slice(0, 200))
  }
  const body = await resp.json().catch(() => ({}))
  const voiceId = (body && (body.voice_id || body.name || body.id || body.path || '')) || fname
  return { voice_id: String(voiceId) }
}

// v2.10: GPT-SoVITS synthesis — POST /infer_classic, payload from Siren-Voice gptsovits_logic.js:156-187.
// Auth: app_key in body (NOT header — GSV is the only provider that puts key in body).
// Version parsing: gptModel "v4::xxx" → version="v4", name="xxx".
// Path auto-complete: refAudioPath without "/" or "\" → prefix "custom_refs/".
// Response: blob → wav artifact.
async function runGptSovits(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runGptSovits: 缺少参数 text')
  const gptModel = vc.gptModel || ''
  if (!gptModel) throw new Error('runGptSovits: 缺少 GPT 模型（请在面板配置 gptModel）')
  const sovitsModel = vc.sovitsModel || ''
  if (!sovitsModel) throw new Error('runGptSovits: 缺少 SoVITS 模型（请在面板配置 sovitsModel）')
  const refAudioPath = String(args && args.voice || vc.refAudioPath || '').trim()
  if (!refAudioPath) throw new Error('runGptSovits: 缺少参考音频路径（voice 或面板 refAudioPath）')
  const refText = vc.refText || ''
  const promptLang = vc.promptLang || '中文'
  const textLang = vc.textLang || '中文'
  const meta = VOICE_PROVIDERS['gptsovits']
  const endpoint = (meta && meta.fixedUrl ? meta.endpoint : vc.endpoint).replace(/\/+$/, '')
  if (!endpoint) throw new Error('runGptSovits: 未配置 endpoint')
  // Version parsing: "v4::model.ckpt" → version="v4", name="model.ckpt"
  let version = 'v4'
  let realGptName = gptModel
  if (gptModel.includes('::')) { const parts = gptModel.split('::'); version = parts[0]; realGptName = parts[1] }
  let realSovitsName = sovitsModel
  if (sovitsModel.includes('::')) realSovitsName = sovitsModel.split('::')[1]
  // Path auto-complete: no "/" or "\" → prefix "custom_refs/"
  let processedRefPath = refAudioPath.trim()
  if (!processedRefPath.includes('/') && !processedRefPath.includes('\\')) {
    processedRefPath = 'custom_refs/' + processedRefPath
  }
  const payload = {
    app_key: vc.apiKey || '',
    version,
    gpt_model_name: realGptName,
    sovits_model_name: realSovitsName,
    ref_audio_path: processedRefPath,
    prompt_text: refText,
    prompt_text_lang: promptLang,
    text,
    text_lang: textLang,
    speed_facter: 1.0,
    temperature: 1.0,
    top_p: 1.0,
    top_k: 15,
    repetition_penalty: 1.35,
    seed: -1,
    text_split_method: '按标点符号切',
    fragment_interval: 0.3,
    parallel_infer: true,
    batch_size: 1,
    batch_threshold: 0.75,
    split_bucket: true,
    sample_steps: 16,
    if_sr: false,
    media_type: 'wav'
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(endpoint + '/infer_classic', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runGptSovits: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    if (resp.status === 401) throw new Error('runGptSovits: API Key 错误或未授权（HTTP 401）')
    const errText = await resp.text().catch(() => '')
    throw new Error('runGptSovits: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const blob = await resp.blob()
  if (!blob || blob.size === 0) throw new Error('runGptSovits: 返回了空音频')
  const buf = Buffer.from(await blob.arrayBuffer())
  const dir = resolveTtsOutputDir(args, exec, 'runGptSovits')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'voice_' + Date.now().toString(36) + '.wav')
  writeFileSync(path, buf)
  return { ok: true, path, model: gptModel, format: 'wav' }
}

// v2.10: VoxCPM synthesis — dual-endpoint POST /v1/audio/clone or /v1/audio/design.
// Auth: X-API-Key (NOT Bearer — VoxCPM uses X-API-Key, Siren-Voice §3.5).
// mode='clone' → /v1/audio/clone with reference_wav_path; else → /v1/audio/design.
// Instruction prefix: (styleInstruction) prepended to text.
// Response: blob → wav artifact.
async function runVoxCpm(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runVoxCpm: 缺少参数 text')
  const mode = vc.mode === 'design' ? 'design' : 'clone'
  const voiceId = String(args && args.voice || vc.voiceId || '').trim()
  const style = String(args && args.style || vc.styleInstruction || '').trim()
  const meta = VOICE_PROVIDERS['voxcpm']
  const endpoint = (meta && meta.fixedUrl ? meta.endpoint : vc.endpoint).replace(/\/+$/, '')
  if (!endpoint) throw new Error('runVoxCpm: 未配置 endpoint')
  let route = '/v1/audio/design'
  const payload = {
    split_method: 'punctuation',
    chunk_min_len: 15,
    chunk_max_len: 60,
    cfg_value: 2.0,
    inference_timesteps: 10,
    min_len: 2,
    max_len: 4096,
    normalize: false,
    denoise: false,
    retry_badcase: true,
    retry_badcase_max_times: 3,
    retry_badcase_ratio_threshold: 6.0
  }
  if (mode === 'clone') {
    if (!voiceId) throw new Error('runVoxCpm: clone 模式需要参考音频路径（voice 或面板 voiceId）')
    route = '/v1/audio/clone'
    payload.reference_wav_path = voiceId
  }
  let instructionText = ''
  if (style) instructionText = '(' + style + ') '
  payload.text = instructionText + text
  const headers = { 'Content-Type': 'application/json' }
  if (vc.apiKey) headers['X-API-Key'] = vc.apiKey
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(endpoint + route, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runVoxCpm: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runVoxCpm: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const blob = await resp.blob()
  if (!blob || blob.size === 0) throw new Error('runVoxCpm: 返回了空音频')
  const buf = Buffer.from(await blob.arrayBuffer())
  const dir = resolveTtsOutputDir(args, exec, 'runVoxCpm')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'voice_' + Date.now().toString(36) + '.wav')
  writeFileSync(path, buf)
  return { ok: true, path, model: 'voxcpm', format: 'wav' }
}

// v2.10: VoxCPM clone — POST /v1/audio/upload (multipart FormData, field "file").
// Auth: X-API-Key (NOT Bearer). Uses native fetch+FormData+Blob.
async function doVoxCpmClone(vc, refPath, exec) {
  const meta = VOICE_PROVIDERS['voxcpm']
  const endpoint = (meta && meta.fixedUrl ? meta.endpoint : vc.endpoint).replace(/\/+$/, '')
  if (!endpoint) throw new Error('doVoxCpmClone: 未配置 endpoint')
  const buf = readFileSync(refPath)
  const fname = String(refPath.replace(/^.*[\\/]/, '') || 'clone_input.wav')
  const fd = new FormData()
  fd.append('file', new Blob([buf]), fname)
  const headers = {}
  if (vc.apiKey) headers['X-API-Key'] = vc.apiKey
  let resp
  try {
    resp = await fetch(endpoint + '/v1/audio/upload', { method: 'POST', headers, body: fd })
  } catch (e) {
    throw new Error('doVoxCpmClone: 上传请求失败 — ' + String(e && e.message || e))
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => '')
    throw new Error('doVoxCpmClone: HTTP ' + resp.status + ' — ' + t.slice(0, 200))
  }
  const body = await resp.json().catch(() => ({}))
  const voiceId = (body && (body.path || body.file || body.id || body.name || '')) || fname
  return { voice_id: String(voiceId) }
}

// ---------- STT execution layer (v2.13) ----------
// Speech-to-text over the OpenAI-compatible /audio/transcriptions protocol.
// Native fetch + FormData + Blob — httpJson is JSON-only (see its comment above)
// and cannot carry a multipart body. Never falls back to process.cwd().
const sttResponseFormatFor = (mode) => (mode === 'timestamps' ? 'verbose_json' : mode === 'srt' ? 'srt' : mode === 'vtt' ? 'vtt' : 'json')

function sttEndpointFor(sc) {
  const meta = STT_PROVIDERS[sc && sc.provider] || {}
  const raw = String((meta.fixedUrl ? meta.endpoint : sc && sc.endpoint) || '').replace(/\/+$/, '')
  if (!raw) return ''
  // v2.13.1: align with the /omni/models stt branch — a bare custom endpoint
  // (no /vN suffix, no explicit /audio/transcriptions path) gets /v1 appended,
  // fixing "model list fetches but transcription fails".
  if (/\/v[0-9]+$/.test(raw) || /\/audio\/transcriptions$/.test(raw)) return raw
  return raw + '/v1'
}

function parseSttExtraParams(text) {
  const s = String(text || '').trim()
  if (!s) return {}
  let parsed
  try {
    parsed = JSON.parse(s)
  } catch {
    throw new Error('STT: extraParams 不是合法 JSON（示例 {"diarize": true}）')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('STT: extraParams 必须是 JSON 对象（示例 {"diarize": true}）')
  }
  return parsed
}

function sttSizeLimitFor(sc) {
  const meta = STT_PROVIDERS[sc && sc.provider] || {}
  return meta.maxBytes > 0 ? meta.maxBytes : MAX_STT_BYTES
}

function sttFormatAllowed(filename, buffer) {
  const lower = String(filename || '').toLowerCase()
  if (STT_AUDIO_EXTS.some((e) => lower.endsWith(e))) return true
  return !!(buffer && buffer.length >= 12) && sniffMediaKind(new Uint8Array(buffer)) === 'audio'
}

// POST one multipart transcription request with retry. Retry = total attempts
// (retryCount, 1..10); retry ONLY on network error / 429 / 5xx, other 4xx throw
// immediately. Returns {ok, text, language, duration, segments}.
async function transcribeBuffer(sc, buffer, filename, opts = {}) {
  const base = sttEndpointFor(sc)
  if (!base) throw new Error('STT: 未配置 endpoint（请到设置页「语音 → STT」填写）')
  const url = /\/audio\/transcriptions$/.test(base) ? base : base + '/audio/transcriptions'
  const responseFormat = (opts && opts.responseFormat) || sttResponseFormatFor(sc.outputMode)
  const extra = (opts && opts.extraParams) || parseSttExtraParams(sc.extraParams)
  const total = Math.max(1, Math.min(10, Math.floor(Number(sc.retryCount) || 1)))
  const timeoutMs = clampTimeout(sc.timeoutMs, 120000)
  const fd = new FormData()
  fd.append('file', new Blob([buffer]), filename || 'audio.wav')
  fd.append('model', sc.model || '')
  fd.append('response_format', responseFormat)
  if (sc.language) fd.append('language', sc.language)
  if (sc.hotwords) fd.append('prompt', sc.hotwords)
  for (const k of Object.keys(extra)) {
    const v = extra[k]
    fd.append(k, typeof v === 'string' ? v : (v && typeof v === 'object' ? JSON.stringify(v) : String(v)))
  }
  let lastErr = ''
  for (let attempt = 1; attempt <= total; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let resp
    try {
      const headers = {}
      if (sc.apiKey) headers['Authorization'] = 'Bearer ' + sc.apiKey
      resp = await fetch(url, { method: 'POST', headers, body: fd, signal: controller.signal })
    } catch (e) {
      clearTimeout(timer)
      // Actionable text: the default FunASR config is valid even when no local
      // server is running, so a raw ECONNREFUSED stack helps nobody.
      lastErr = (e && e.name === 'AbortError')
        ? 'STT: 请求超时（' + timeoutMs + 'ms）。请确认服务正常，或到设置页「语音 → STT」调整超时/更换供应商。'
        : 'STT: 无法连接 ' + url + '（' + sc.provider + '）。请确认服务已启动，或到设置页「语音 → STT」更换供应商/端点后重试。'
      if (attempt >= total) throw new Error(lastErr)
      await sleep(250 * attempt)
      continue
    }
    clearTimeout(timer)
    if (resp.ok) {
      const ct = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '')
      const raw = await resp.text()
      if (/json/i.test(ct)) {
        let body = null
        try { body = raw ? JSON.parse(raw) : null } catch { body = null }
        if (body && typeof body === 'object') {
          // Tool results pass through the harness lossless-JSON gate: any
          // undefined-valued own key is rejected. Omit duration when absent
          // or non-finite; normalize segment timestamps to null.
          const segments = Array.isArray(body.segments)
            ? body.segments.map((s) => ({
                start: (s && s.start) ?? null,
                end: (s && s.end) ?? null,
                text: (s && s.text) ?? null
              }))
            : []
          const ret = { ok: true, text: String(body.text || ''), language: body.language || sc.language || '', segments }
          if (typeof body.duration === 'number' && Number.isFinite(body.duration)) ret.duration = body.duration
          return ret
        }
        return { ok: true, text: raw, language: sc.language || '', segments: [] }
      }
      return { ok: true, text: raw, language: sc.language || '', segments: [] }
    }
    const bodyText = await resp.text().catch(() => '')
    if (resp.status === 429 || resp.status >= 500) {
      lastErr = 'STT: 服务端错误 HTTP ' + resp.status + '（' + sc.provider + '）— ' + bodyText.slice(0, 200)
      if (attempt >= total) break
      await sleep(250 * attempt)
      continue
    }
    throw new Error('STT: HTTP ' + resp.status + ' — ' + bodyText.slice(0, 300))
  }
  throw new Error(lastErr || 'STT: 转写失败')
}

// Write srt/vtt under <dir>/transcripts/<baseName>-<ts>.<ext>, return abs path.
function sttSaveSubtitle(text, mode, dir, baseName) {
  const ext = mode === 'vtt' ? 'vtt' : 'srt'
  const outDir = join(dir, 'transcripts')
  mkdirSync(outDir, { recursive: true })
  const path = join(outDir, String(baseName || 'transcript').replace(/[\\/:*?"<>|]/g, '_') + '-' + Date.now().toString(36) + '.' + ext)
  writeFileSync(path, String(text || ''), 'utf8')
  return path
}

// Resolve the audio source (attachment_id first, then audio_path), run the
// pre-flight guards, transcribe, and persist srt/vtt subtitles when asked.
async function runOpenAiStt(sc, args, exec) {
  const attachmentId = String((args && args.attachment_id) || '').trim()
  const audioPath = String((args && args.audio_path) || '').trim()
  if (!attachmentId && !audioPath) throw new Error('必须提供 audio_path（音频文件路径）或 attachment_id（上传音频的附件 id）')
  const limit = sttSizeLimitFor(sc)
  const tooBig = () => new Error('音频超过 ' + Math.round(limit / 1024 / 1024) + 'MB 上限（' + sc.provider + '）。建议先压缩或切片，或改用本地 FunASR/自定义服务')
  let buffer
  let filename
  if (attachmentId) {
    const session = exec && exec.agent && exec.agent.session
    if (!session || !Array.isArray(session.events)) throw new Error('当前执行上下文无会话事件日志，无法解析 attachment_id')
    const ref = collectFileAttachmentRefs(session.events).find((r) => String(r.attachmentId || r.id) === String(attachmentId))
    if (!ref) throw new Error('未知附件 id "' + attachmentId + '"（必须来自本次对话中上传的音频文件）')
    const attachments = appCtx && typeof appCtx.get === 'function' ? appCtx.get('attachments') : null
    if (!attachments || typeof attachments.readFileStream !== 'function') throw new Error('附件服务不可用（缺少 readFileStream）')
    const chunks = []
    let total = 0
    for await (const chunk of attachments.readFileStream(ref)) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      total += part.length
      if (total > limit) throw tooBig()
      chunks.push(part)
    }
    buffer = Buffer.concat(chunks)
    filename = String((ref && (ref.name || ref.filename)) || 'audio.wav')
  } else {
    let resolved = audioPath
    if (!isAbsoluteLocalPath(audioPath)) {
      const cwd = sessionCwd(exec)
      if (!cwd) throw new Error('无法确定会话工作目录，无法解析相对路径：' + audioPath)
      resolved = join(cwd, audioPath)
    }
    try {
      buffer = readFileSync(resolved)
    } catch (e) {
      throw new Error('无法读取音频文件 "' + audioPath + '"：' + String(e && e.message || e))
    }
    filename = String(resolved.replace(/^.*[\\/]/, '') || 'audio.wav')
  }
  if (!buffer || buffer.length === 0) throw new Error('音频读取失败（无数据）')
  if (buffer.length > limit) throw tooBig()
  if (!sttFormatAllowed(filename, buffer)) {
    throw new Error('不支持的音频格式：' + filename + '（支持 ' + STT_AUDIO_EXTS.join('/') + '）。微信语音(silk)等请先转换为 mp3/wav')
  }
  const extra = parseSttExtraParams(sc.extraParams)
  const res = await transcribeBuffer(sc, buffer, filename, { extraParams: extra })
  const mode = sc.outputMode || 'text'
  if ((mode === 'srt' || mode === 'vtt') && res && res.ok && res.text) {
    const cwd = sessionCwd(exec)
    if (!cwd) throw new Error('无法确定会话工作目录，无法保存字幕文件')
    res.filePath = sttSaveSubtitle(res.text, mode, join(cwd, '.omni-workstation'), filename.replace(/\.[^.\\/]+$/, '') || 'transcript')
  }
  return res
}

// v2.10: TTS-WebUI synthesis — POST /v1/audio/speech (OpenAI-compatible).
// Auth: Authorization: Bearer (only if apiKey non-empty, keyRequired=false).
// Body: {model, input, voice, response_format}. Response: blob → artifact.
async function runTtsWebui(vc, args, exec) {
  const text = String(args && args.text || '').trim()
  if (!text) throw new Error('runTtsWebui: 缺少参数 text')
  const model = vc.model || ''
  if (!model) throw new Error('runTtsWebui: 缺少 model（请在面板配置模型名称）')
  const voiceId = String(args && args.voice || vc.voiceId || '').trim()
  if (!voiceId) throw new Error('runTtsWebui: 缺少 voice（音色名称，跟随模型）')
  const outputFormat = vc.outputFormat || 'wav'
  const endpoint = (vc.endpoint || '').replace(/\/+$/, '')
  if (!endpoint) throw new Error('runTtsWebui: 未配置 endpoint（TTS-WebUI 需手动填写端点 URL）')
  let base = endpoint
  if (!/\/v[0-9]+$/.test(base)) base = base + '/v1'
  const payload = { model, input: text, voice: voiceId, response_format: outputFormat }
  const headers = { 'Content-Type': 'application/json' }
  if (vc.apiKey) headers['Authorization'] = 'Bearer ' + vc.apiKey
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), vc.timeoutMs || 120000)
  let resp
  try {
    resp = await fetch(base + '/audio/speech', { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })
  } catch (e) {
    clearTimeout(timeout)
    throw new Error('runTtsWebui: 请求失败 — ' + String(e && e.message || e))
  }
  clearTimeout(timeout)
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error('runTtsWebui: HTTP ' + resp.status + ' — ' + errText.slice(0, 200))
  }
  const blob = await resp.blob()
  if (!blob || blob.size === 0) throw new Error('runTtsWebui: 返回了空音频')
  const buf = Buffer.from(await blob.arrayBuffer())
  const dir = resolveTtsOutputDir(args, exec, 'runTtsWebui')
  mkdirSync(dir, { recursive: true })
  const ext = outputFormat === 'mp3' ? 'mp3' : outputFormat === 'pcm16' ? 'pcm' : 'wav'
  const path = join(dir, 'voice_' + Date.now().toString(36) + '.' + ext)
  writeFileSync(path, buf)
  return { ok: true, path, model, format: ext }
}

const buildVideoToolDef = (vc, toolName, desc, cardType) => defineTool({
  name: toolName,
  description: (cardType === 'general')
    ? '生成视频并保存到指定目录，返回文件路径。prompt 描述视频内容；image 可选——传入图片路径或公网图片 URL 时以图生视频（i2v），否则文生视频（t2v）。output_dir 指定保存目录（不指定则保存到工作区 .omni-workstation/videos/ 目录）。视频生成是异步任务，可能耗时数分钟。当前面板初始默认：时长 ' + (vc && vc.seconds ? vc.seconds : 5) + 's、画幅 ' + (vc && vc.aspectRatio ? vc.aspectRatio : '16:9') + '、重试 ' + (vc && vc.retryCount ? vc.retryCount : 1) + ' 次——这些仅为初始默认值；若用户在对话中明确要求其他值（如"改为1:1""生成10秒""1080p"），必须以用户要求为最高优先级，通过 seconds / aspect_ratio / resolution 参数覆盖面板默认。' + (vc && vc.model ? ' 当前模型: ' + vc.model + '。' + dashscopeModeDescription(vc.model) : '')
    : (desc || '生成视频并保存到指定目录，返回文件路径。'),
  parameters: {
    prompt: { type: 'string', required: true, description: '视频内容提示词：详细描述画面主体、动作、运镜、风格、光线、环境等' },
    image: { type: 'string', description: '图片路径（本地文件）或公网图片 URL（可选）。在 i2v 模式下作为首帧；在 r2v 模式下作为参考图（reference_image）；在 videoedit 模式下作为参考图。' },
    seconds: { type: 'number', description: '视频时长（秒）。默认取面板初始值；用户提示词明确指定的时长优先' },
    aspect_ratio: { type: 'string', description: '画幅，如 16:9 / 9:16 / 1:1 / 4:3 / 3:4。默认取面板初始值；用户提示词明确指定（如"改为1:1"）时必须以用户要求为准' },
    resolution: { type: 'string', description: '分辨率（720p/1080p/768p，部分协议支持），由 AI 按需自行决定；不传用面板默认 720p' },
    output_dir: { type: 'string', description: '保存目录，绝对路径或相对当前工作区的相对路径。不指定则保存到 .omni-workstation/videos/ 目录。如项目有专门的视频目录，可传入该路径。' },
    ...(vc && vc.protocol === 'dashscope-video' ? {
      reference_video: { type: 'string', description: '参考视频或待编辑视频的路径：本地文件路径或公网 URL（仅 DashScope 协议）。用于 wan2.7-r2v（参考视频）或 wan2.7-videoedit（视频编辑）。本地文件会自动上传到 DashScope 临时存储（48h 有效）。' },
      extra_input: { type: 'string', description: '自定义 DashScope input 字段，JSON 字符串格式（如 \'{"key":"value"}\'），浅合并到请求 input 中。用于全能模型（如 wan3.0）的模型专属字段。' },
      extra_parameters: { type: 'string', description: '自定义 DashScope parameters 字段，JSON 字符串格式（如 \'{"seed":123}\'），浅合并到请求 parameters 中。用于模型专属参数。' }
    } : {})
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        path: { type: 'string' },
        url: { type: 'string' },
        model: { type: 'string' },
        protocol: { type: 'string' },
        seconds: { type: 'number' },
        attempts: { type: 'number' },
        detail: { type: 'string' }
      }
    },
    render: (args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '视频生成失败：' + (value && value.detail ? value.detail : JSON.stringify(value || {})) }]
      }
      return [{ type: 'text', text: '## 视频生成结果\n\n文件: ' + (value.path || '') + '\n\n— 模型: ' + (value.model || '未知') + ' · 协议: ' + (value.protocol || '') + ' · 时长: ' + (value.seconds || '') + 's · 尝试: ' + (value.attempts || 1) + ' 次' }]
    }
  },
  async execute(args, exec) {
    const prompt = String(args && args.prompt || '').trim()
    if (!prompt) throw new Error(toolName + ': 缺少参数 prompt（视频描述）')
    if (!isVideoConfigValid(vc)) {
      throw new Error(toolName + ': 视频配置无效。请在设置页「视频」面板配置完整的 API（供应商 + 端点 + Key + 模型）。')
    }
    return runVideoGeneration(vc, args, exec)
  }
})

const buildSpeakToolDef = (vc) => defineTool({
  name: 'speak',
  description: '将文本转为语音并保存为音频文件，返回文件路径。text 是要朗读的文本；'
    + 'voice 可选——预置音色 ID 或音色描述文本；'
    + (vc.provider === 'mimo' ? 'voice_sample_path 可选——参考音频文件路径（由 clone_voice 工具返回，传入后使用克隆音色合成）；' : '')
    + 'style 可选——自然语言风格指令（如"温柔但疲惫，语速偏慢"），也可用音频标签如(唱歌)前缀。'
    + (vc.provider === 'minimax'
      ? 'minimax 下 voice 为 voice_id（可用 clone_voice 工具克隆得到的音色 id 复用）。当前 voice_id: ' + (vc.voiceId || '') + '。'
      : vc.provider === 'doubao'
      ? 'doubao 下 voice 为 speaker_id（可用 clone_voice 工具克隆得到的音色 id 复用）。当前 speaker_id: ' + (vc.voiceId || '') + '。传入复刻音色（S_ 前缀或面板自定义音色名）时自动使用复刻区配置的 ICL 模型与凭据合成，无需指定模型。'
      : vc.provider === 'indextts'
      ? 'indextts 下 voice 为参考音色名称（从 /api/v1/voices 获取，或 clone_voice 上传后返回的名称）。当前音色: ' + (vc.voiceId || '') + '。'
      : vc.provider === 'gptsovits'
      ? 'gptsovits 下 voice 为参考音频路径（覆盖面板配置的 refAudioPath）。当前 GPT 模型: ' + (vc.gptModel || '') + '、SoVITS 模型: ' + (vc.sovitsModel || '') + '。'
      : vc.provider === 'voxcpm'
      ? 'voxcpm 下 voice 为参考音频路径（clone 模式从 /v1/audio/list 获取，或 clone_voice 上传后返回）。当前模式: ' + (vc.mode || 'clone') + '。'
      : vc.provider === 'tts-webui'
      ? 'tts-webui 下 voice 为音色名称（跟随模型，从 /v1/models 获取）。当前模型: ' + (vc.model || '') + '、音色: ' + (vc.voiceId || '') + '。'
      : 'mimo 下可用 clone_voice 工具克隆音色，克隆后在 speak 中传入 voice_sample_path 参数复用。当前音色: ' + (vc.voiceId || 'mimo_default') + '。')
    + '正常情况下不传 voice/voice_sample_path，使用面板配置的默认音色。当前模型: ' + (vc && vc.model ? vc.model : 'mimo-v2.5-tts') + '。',
  parameters: {
    text: { type: 'string', required: true, description: '要转为语音的文本' },
    voice: { type: 'string', description: '音色：预置音色 ID（如 mimo_default/冰糖/Chloe）或音色描述文本（voicedesign 模型下用）' },
    ...(vc.provider === 'mimo' ? { voice_sample_path: { type: 'string', description: '参考音频文件路径（mimo 克隆复用——由 clone_voice 工具返回，传入后使用克隆音色合成）' } } : {}),
    style: { type: 'string', description: '自然语言风格指令，如"温柔但疲惫，语速偏慢"。也可用 (风格) 标签和 [细粒度标签] 嵌入文本' },
    output_dir: { type: 'string', description: '保存目录（绝对路径，或相对工作区的路径）；不指定则保存到工作区 .omni-workstation/audio/ 目录' }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        path: { type: 'string' },
        model: { type: 'string' },
        format: { type: 'string' },
        detail: { type: 'string' }
      }
    },
    render: (args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '语音合成失败：' + (value && value.detail ? value.detail : JSON.stringify(value || {})) }]
      }
      var p = String(value.path || '').replace(/\\/g, '/')
      return [{ type: 'text', text: '## 语音合成结果\n\n文件: ' + p + '\n\n— 模型: ' + (value.model || '未知') + ' · 格式: ' + (value.format || 'wav') + '\n\n<audio controls src="file:///' + p + '">语音播放器</audio>' }]
    }
  },
  async execute(args, exec) {
    const text = String(args && args.text || '').trim()
    if (!text) throw new Error('speak: 缺少参数 text（要合成的文本）')
    const ctx = appCtx
    const cfg = await loadConfig(ctx)
    const vc = cfg.voiceConfig || defaultVoiceConfig()
    if (!isVoiceConfigValid(vc)) {
      throw new Error('speak: 语音配置无效。请在设置页「语音」面板配置完整的 API（供应商 + 端点 + Key + 模型）。')
    }
    return dispatchTtsSynthesis(vc, args, exec, cfg)
  }
})

// v2.13.1: shared TTS dispatch — speak execute and the /omni/tts/test route.
// Moved verbatim from the former speak execute tail (behavior byte-equal).
async function dispatchTtsSynthesis(vc, args, exec, cfg) {
  // MiMo inline clone: AI passes voice_sample_path from clone_voice tool result.
  // Override model to voiceclone so runMimoTts (line 2721) reads the sample
  // as base64 into audio.voice. Normal speak (no voice_sample_path) is unaffected.
  // Guard is === 'mimo' (not !== 'minimax') because execute reads live config
  // and provider could have switched to doubao/indextts/etc. between registration
  // and call — only mimo has synthesis wired.
  if (args.voice_sample_path && vc.provider === 'mimo') {
    const { existsSync } = await import('node:fs')
    if (!existsSync(args.voice_sample_path)) throw new Error('speak: 参考音频文件不存在: ' + args.voice_sample_path)
    const cloneVc = Object.assign({}, vc, { model: 'mimo-v2.5-tts-voiceclone' })
    return runMimoTts(cloneVc, args, exec)
  }
  if (vc.provider === 'minimax') return runMinimaxTts(vc, args, exec)
  if (vc.provider === 'doubao') {
    const speaker = String(args && args.voice || vc.voiceId || '').trim()
    const dcp = resolveDoubaoClonePreset(speaker, cfg)
    if (!dcp) return runDoubaoTts(vc, args, exec)
    // v2.9.13: 复刻音色（自定义）→ 自动切到该预设的 ICL 模型 + 复刻区独立协议/凭据合成。
    // 内置 s 开头音色走上方配置（seed-tts-2.0）；S_ 复刻音色只能配 seed-icl-* 模型，混用会 403。
    // 预设为唯一凭据源（不复用上方 vc 的 appId/accessKey/apiKey，防止 V3 预设泄漏 V1 遗留凭据）。
    const ttsVc = Object.assign({}, vc, {
      model: dcp.cloneModel || 'seed-icl-2.0',
      apiVersion: dcp.apiVersion || 'v1',
      appId: dcp.appId || '',
      accessKey: dcp.accessToken || '',
      apiKey: dcp.apiKey || ''
    })
    return runDoubaoTts(ttsVc, args, exec)
  }
  // v2.10: route to local providers
  if (vc.provider === 'indextts') return runIndexTts(vc, args, exec)
  if (vc.provider === 'gptsovits') return runGptSovits(vc, args, exec)
  if (vc.provider === 'voxcpm') return runVoxCpm(vc, args, exec)
  if (vc.provider === 'tts-webui') return runTtsWebui(vc, args, exec)
  return runMimoTts(vc, args, exec)
}

// v2.9.7: unified clone_voice — clone-only (no synthesis). Replaces the old
// mimo clone+synthesize tool and the old minimax_clone_voice tool. The AI
// clones once, then reuses the result in subsequent speak calls:
//   minimax → speak(voice=<voice_id>)   (persistent voice_id on MiniMax servers)
//   mimo    → speak(voice_sample_path=<path>)  (inline base64 clone per call)
// Normal case: AI calls speak without voice/voice_sample_path → uses user's
// configured voiceId (no conflict — AI clone never writes to config).
const buildCloneVoiceToolDef = (vc) => defineTool({
  name: 'clone_voice',
  description: '克隆音色（仅当用户明确要求时调用）。'
    + (vc.provider === 'minimax'
      ? 'minimax 供应商：上传参考音频 → 注册持久 voice_id → 后续 speak 调用传入 voice 参数 = 返回的 voice_id 即可复用克隆音色。voice_id 可选（不填自动生成 clone_<ts>）；text 可选（传了返回试听 demo_audio）。'
      : vc.provider === 'doubao'
      ? 'doubao 供应商：上传参考音频 → 异步训练 → 拿到 speaker_id → 后续 speak 传 voice 参数 = speaker_id 复用。不填 voice_sample_path 时使用面板音色预设中配置的参考音频路径；不填 voice_id 时使用预设的 speaker_id。用户可提供 app_id 和 access_key 覆盖面板凭据。训练可能需数秒。'
      : vc.provider === 'indextts'
      ? 'indextts 供应商：上传参考音频到后端 → 返回音色名称 → 后续 speak 传 voice 参数 = 返回的名称即可复用。'
      : vc.provider === 'gptsovits'
      ? 'gptsovits 供应商：确认参考音频路径有效 → 后续 speak 传 voice 参数 = 该路径即可复用（每次合成自动使用参考音频，无需独立克隆 API）。'
      : vc.provider === 'voxcpm'
      ? 'voxcpm 供应商：上传参考音频到后端 → 返回参考路径 → 后续 speak 传 voice 参数 = 返回的路径即可复用（仅 clone 模式可用）。'
      : 'mimo 供应商：确认采样音频路径 → 后续 speak 调用传入 voice_sample_path 参数 = 返回的路径即可复用克隆音色（每次合成内联克隆）。')
    + '正常情况下直接使用 speak 工具（使用面板配置的默认音色），不需要克隆。'
    + 'voice_sample_path 可选（doubao 不填时用面板预设路径；mimo/minimax 必填）。',
  parameters: {
    voice_sample_path: { type: 'string', description: '参考音频文件本地路径（doubao 不填时用面板预设路径）' },
    voice_id: { type: 'string', description: '自定义音色 id（doubao 不填时用预设的 speaker_id）' },
    app_id: { type: 'string', description: '覆盖面板 App ID（仅 doubao，仅当用户提供新凭据时）' },
    access_key: { type: 'string', description: '覆盖面板 Access Key（仅 doubao，仅当用户提供新凭据时）' },
    text: { type: 'string', description: '试听文本（可选）' }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        voice_id: { type: 'string' },
        voice_sample_path: { type: 'string' },
        demo_audio: { type: 'string' },
        detail: { type: 'string' }
      }
    },
    render: (args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '音色克隆失败：' + (value && value.detail ? value.detail : JSON.stringify(value || {})) }]
      }
      if (value.voice_id) {
        return [{ type: 'text', text: '## 音色克隆成功\n\nvoice_id: ' + value.voice_id + (value.demo_audio ? '\n\n试听: ' + value.demo_audio : '') + '\n\n— 后续调用 speak 时传入 voice="' + value.voice_id + '" 即可使用此克隆音色。' }]
      }
      return [{ type: 'text', text: '## 音色克隆确认\n\nvoice_sample_path: ' + (value.voice_sample_path || '') + '\n\n— 后续调用 speak 时传入 voice_sample_path="' + (value.voice_sample_path || '') + '" 即可使用此克隆音色（每次合成内联克隆）。' }]
    }
  },
  async execute(args, exec) {
    const ctx = appCtx
    const cfg = await loadConfig(ctx)
    const vc = cfg.voiceConfig || defaultVoiceConfig()
    if (!isVoiceConfigValid(vc)) {
      throw new Error('clone_voice: 语音配置无效。请在设置页「语音」面板配置完整的 API。')
    }
    // v2.9.9: for doubao, use active preset's refAudioPath/speakerId as defaults
    const dcp = vc.provider === 'doubao'
      ? (cfg.doubaoClonePresets || []).find((p) => p.id === cfg.activeDoubaoClonePreset) || {}
      : {}
    let samplePath = String(args && args.voice_sample_path || '').trim()
    if (!samplePath && vc.provider === 'doubao' && dcp.refAudioPath) samplePath = dcp.refAudioPath
    if (!samplePath) throw new Error('clone_voice: 缺少参考音频路径（voice_sample_path 或面板预设配置）')
    const { existsSync } = await import('node:fs')
    if (!existsSync(samplePath)) throw new Error('clone_voice: 参考音频文件不存在: ' + samplePath)
    if (vc.provider === 'minimax') {
      const voiceId = String(args && args.voice_id || '').trim() || ('clone_' + Date.now().toString(36))
      // guard: reject voice_id that collides with the user's configured voiceId
      // (server-side overwrite would silently change the user's panel-selected voice)
      if (voiceId === vc.voiceId) throw new Error('clone_voice: voice_id 与面板配置的当前音色相同，请换一个 id')
      const r = await doMinimaxClone(vc, samplePath, voiceId, args.text || '', vc.model)
      // build return conditionally — demo_audio may be null (text not passed);
      // output.schema declares type:'string' so null would fail harness validation
      const ret = { ok: true, voice_id: r.voice_id }
      if (r.demo_audio) ret.demo_audio = r.demo_audio
      return ret
    } else if (vc.provider === 'doubao') {
      // v2.9.11: use preset's appId/accessToken; speakerId-only mode (no re-clone needed)
      const voiceId = String(args && args.voice_id || '').trim() || dcp.speakerId || ('clone_' + Date.now().toString(36))
      // v2.9.11: if no samplePath and no preset refAudioPath, but speakerId exists → skip clone, return directly
      if (!samplePath && dcp.speakerId) {
        const ret = { ok: true, voice_id: dcp.speakerId }
        ret.detail = '该 speaker_id 已配置，可直接用 speak(voice=' + dcp.speakerId + ') 合成'
        return ret
      }
      if (!samplePath) throw new Error('clone_voice: 缺少参考音频路径（voice_sample_path 或面板预设配置）')
      // v2.9.11: use preset's appId/accessToken
      // v2.9.13: 复刻区为唯一凭据源（不复用上方 vc，防 V1/V3 凭据串用）
      const cloneVc = Object.assign({}, vc)
      cloneVc.appId = dcp.appId || ''
      cloneVc.accessKey = dcp.accessToken || ''
      cloneVc.apiKey = dcp.apiKey || ''
      if (args.app_id) cloneVc.appId = args.app_id
      if (args.access_key) cloneVc.accessKey = args.access_key
      // v2.9.13: 复刻区协议优先（克隆与生成区各自独立）
      const r = await doDoubaoClone(cloneVc, samplePath, voiceId, args.text || '', dcp.cloneModel || 'seed-icl-2.0', dcp.apiVersion || vc.apiVersion || 'v1')
      const ret = { ok: true, voice_id: r.speaker_id }
      if (r.status === 2 || r.status === 4) {
        if (r.demo_audio) ret.demo_audio = r.demo_audio
      } else {
        ret.detail = '训练仍在进行中（status=' + r.status + '），稍后可重试'
      }
      return ret
    } else if (vc.provider === 'mimo') {
      return { ok: true, voice_sample_path: samplePath }
    } else if (vc.provider === 'indextts') {
      const r = await doIndexTtsClone(vc, samplePath, exec)
      return { ok: true, voice_id: r.voice_id }
    } else if (vc.provider === 'gptsovits') {
      // v2.10: GSV inline clone — validate path exists (already checked above), return for reuse
      return { ok: true, voice_sample_path: samplePath }
    } else if (vc.provider === 'voxcpm') {
      const r = await doVoxCpmClone(vc, samplePath, exec)
      return { ok: true, voice_id: r.voice_id }
    } else {
      throw new Error('clone_voice: 当前供应商不支持克隆（仅 mimo/minimax/doubao/indextts/gptsovits/voxcpm）')
    }
  }
})

// v2.13: mm:ss (hh:mm:ss once >= 1h) for STT timestamp rendering.
function sttTimestamp(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(n / 3600)
  const mm = String(Math.floor((n % 3600) / 60)).padStart(2, '0')
  const ss = String(n % 60).padStart(2, '0')
  return h > 0 ? String(h).padStart(2, '0') + ':' + mm + ':' + ss : mm + ':' + ss
}

// v2.13.1: per-call transcribe arg merge. Panel config is the DEFAULT request
// params; only non-empty (language trimmed) / whitelisted (output_mode) values
// from the tool call shadow it. Pure function — exported for unit tests.
function mergeTranscribeArgs(live, args) {
  const merged = Object.assign({}, live)
  const lang = String((args && args.language) || '').trim()
  if (lang) merged.language = lang
  const hot = String((args && args.hotwords) || '')
  if (hot) merged.hotwords = hot
  const om = String((args && args.output_mode) || '')
  if (STT_OUTPUT_MODES.includes(om)) merged.outputMode = om
  return merged
}

// v2.13: transcribe (speech-to-text) tool. The audio counterpart of speak:
// turns an audio file / uploaded attachment into text via the configured STT
// provider. Registered only when voiceEnabled + sttEnabled + valid STT config.
const buildTranscribeToolDef = (sc) => defineTool({
  name: 'transcribe',
  description: '【语音转文字（听写）首选工具】把音频/录音转成文字，支持本地路径（audio_path）或用户上传的音频附件（attachment_id）。'
    + '当本工具可用时，一切把语音/录音转成文字的需求一律使用本工具——不要用 analyze_media 处理音频（音频通道已由本工具接管，会被拒绝）。'
    + '注意：本工具只负责转写，不会理解/总结音频内容；拿到文字后由你自己作答。'
    + '输出样式默认由设置页「语音 → STT」决定（纯文字 / 带时间戳 / 字幕文件 srt·vtt）；可按需用 output_mode 覆盖。'
    + '面板配置即为默认请求参数——无用户特别要求时不要传覆盖参数。'
    + 'language 与 hotwords 可选，留空则沿用面板配置（当前语言: ' + ((sc && sc.language) || '自动') + '）。'
    + '当前模型: ' + ((sc && sc.model) || '') + '。',
  parameters: {
    audio_path: { type: 'string', description: '要转写的音频文件本地路径（绝对路径，或相对当前工作目录的路径）。与 attachment_id 二选一。' },
    attachment_id: { type: 'string', description: '上传音频的附件 id（形如 "sha256:..."，用户在对话中上传文件后获得）。与 audio_path 二选一；同时给出时以 attachment_id 为准。' },
    language: { type: 'string', description: '可选——覆盖面板配置的识别语言（如 zh / en / ja）；留空用面板配置。' },
    hotwords: { type: 'string', description: '可选——覆盖面板配置的热词/提示词（专有名词、人名等，空格分隔）；留空用面板配置。' },
    output_mode: { type: 'string', description: '可选——覆盖面板输出样式：text / timestamps / srt / vtt；留空用面板配置。' }
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        text: { type: 'string' },
        language: { type: 'string' },
        duration: { type: 'number' },
        filePath: { type: 'string' },
        segments: { type: 'array', items: { type: 'object', additionalProperties: true } },
        detail: { type: 'string' }
      }
    },
    // 只返回文本块：绝不可返回 audio/image 块——插件 agent/pre-step 会对纯文本模型
    // 静默剥离工具结果里的非文本块，返回音频块会让本工具失效（先例 vision-tools.js show_video）。
    render: (args, value) => {
      if (!value || !value.ok) {
        return [{ type: 'text', text: '语音转写失败：' + (value && value.detail ? value.detail : JSON.stringify(value || {})) }]
      }
      const segs = Array.isArray(value.segments) ? value.segments : []
      const lines = []
      if (segs.length > 0) {
        lines.push('## 语音转写结果（带时间戳）')
        for (const s of segs) {
          lines.push('[' + sttTimestamp(s && s.start) + ' – ' + sttTimestamp(s && s.end) + '] ' + String((s && s.text) || ''))
        }
      } else {
        lines.push('## 语音转写结果')
        lines.push(String(value.text || ''))
      }
      if (value.filePath) lines.push('\n字幕文件: ' + String(value.filePath).replace(/\\/g, '/'))
      lines.push('\n— 模型: ' + ((sc && sc.model) || '未知') + ' · 语言: ' + (value.language || '自动'))
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args, exec) {
    const ctx = appCtx
    const cfg = await loadConfig(ctx)
    const live = cfg.voiceConfigStt || defaultSttConfig()
    if (!isSttConfigValid(live)) {
      throw new Error('transcribe: STT 配置无效。请在设置页「语音 → STT」配置供应商 + Key + 模型。')
    }
    // Per-call overrides: only non-empty values shadow the panel config.
    const merged = mergeTranscribeArgs(live, args)
    return runOpenAiStt(merged, args, exec)
  }
})

// v2.17: the fallback chain is active only while its switch is on. The name is
// kept (it is the single predicate every caller uses) but "has models" now
// means "would actually be called".
function fallbackHasModels(cfg) {
  const fb = cfg && cfg.fallbackConfig
  if (!fb || fb.enabled === false) return false
  return Array.isArray(fb.models) && fb.models.length > 0
}

// ---------- auto-vision twin route (ONE image-capable picker entry) ----------
// v1.8: a single fixed twin route `auto-vision` (display "+ Auto Vision")
// declares `inputModalities: ['text','image']` — the ONLY lever the harness
// prompt admission uses to allow image upload. listModels/resolveModel return
// exactly ONE model `auto-vision` so the picker grows by +1 entry (not a
// full catalog mirror). The twin's stream() delegates to the LAST source
// provider+model the agent used (tracked via agent/request, module-level),
// rewriting image blocks to an analyze_image marker before delegating to the
// (text-only) source; native-multimodal source models keep the image
// (preserveImageInput). The original provider group is never modified.
function makeTwinAdapter(ctx, provider) {
  const twinRoute = 'auto-vision'
  // The source adapter must NOT be resolved eagerly: providers backed by user
  // settings register their routes LIVE once the settings document loads,
  // i.e. AFTER this plugin's apply. Resolve lazily per call. v1.8 reads the
  // module-level lastSourceProvider (set by agent/request) so the twin
  // delegates to the most-recently-used source — the `provider` arg is only a
  // fallback used before any agent/request has been tracked.
  const sourceProvider = () => lastSourceProvider || provider
  const originalAdapter = () => {
    try {
      return ctx.llm.registration(sourceProvider()).adapter
    } catch {
      return undefined
    }
  }
  const sourceAcceptsImages = async () => {
    const original = originalAdapter()
    if (original === undefined || typeof original.resolveModel !== 'function') return false
    try {
      const info = await original.resolveModel(sourceProvider(), lastSourceModel)
      return Array.isArray(info && info.inputModalities) && info.inputModalities.includes('image')
    } catch {
      return false
    }
  }
  const preserveImageInput = () => sourceAcceptsImages()
  const adapter = {
    providerInfo() {
      // v1.9: generic name — no provider/model suffix, since auto-vision
      // delegates to the LAST source (not a fixed provider). Showing a
      // specific model name misled users into thinking routing was fixed.
      return { id: twinRoute, name: 'Auto Vision' }
    },
    providerRetryPolicy() {
      const original = originalAdapter()
      try {
        return original && typeof original.providerRetryPolicy === 'function'
          ? original.providerRetryPolicy(sourceProvider())
          : undefined
      } catch {
        return undefined
      }
    },
    async listModels() {
      // v1.8: exactly ONE model so the picker shows a single "+ Auto Vision"
      // entry instead of mirroring the whole source catalog.
      return [{ id: 'auto-vision', name: 'Auto Vision', provider: twinRoute, inputModalities: ['text', 'image'] }]
    },
    async resolveModel(_provider, _model) {
      // v1.8: always resolve to the single twin model. The harness admission
      // gate calls resolveModelInfo(provider, model); returning id !== the
      // requested model would raise INVALID_MODEL_INFO at boot.
      return { id: 'auto-vision', provider: twinRoute, name: 'Auto Vision', inputModalities: ['text', 'image'] }
    },
    async *stream(options) {
      const messages = options.messages ?? []
      let keepOriginalImages = false
      if (typeof preserveImageInput === 'function') {
        try {
          keepOriginalImages = (await preserveImageInput()) === true
        } catch {
          // Capability probing is best-effort. If metadata cannot be resolved,
          // fall back to the safe text-only bridge instead of leaking an image
          // into an adapter that may reject it.
          keepOriginalImages = false
        }
      }
      // Rewrite image blocks ANYWHERE in the model input — including inside
      // tool-result blocks — before delegating to the text-only source. The
      // session log keeps the original blocks, so the Web UI still shows the
      // uploaded image.
      const rewritten = keepOriginalImages ? messages : messages.map((message) => {
        if (!message || !Array.isArray(message.content)) return message
        const result = rewriteImagesDeep(message.content, (block) => {
          const attachment = block.attachment || {}
          const id = attachment.attachmentId ?? attachment.id ?? 'unknown'
          const name = attachment.name ?? '图片'
          return [{
            type: 'text',
            text: '[图片「' + name + '」已上传，附件 id 为「' + id + '」。当前对话模型无法直接查看图片；需要看图时' + viewImageToolHint() + '，传入 attachment_id: "' + id + '" 和具体问题（如"这张图反映了什么？"）。]'
          }]
        })
        return result.changed ? { ...message, content: result.content } : message
      })
      // Delegate to the LAST source provider+model (NOT the twin route) so
      // the text brain answers while analyze_image acts as the eyes. Passing
      // the twin route here would recurse into this very stream.
      yield* ctx.llm.stream({ ...options, provider: sourceProvider(), model: lastSourceModel, messages: rewritten })
    }
  }
  // v2.7.4: newer dsh agent-loop resolves EVERY request through llm.prepareCall →
  // adapter.prepareCall; adapters lacking the method crash mirror routes with
  // "registration.adapter.prepareCall is not a function". Inherit source model
  // capability metadata when resolvable, then re-brand provider/id to THIS route
  // (dsh-llm normalizeModelInfo requires provider===route.id && id===requested).
  adapter.prepareCall = async function (_provider, model, signal) {
    const original = originalAdapter()
    let base = undefined
    if (original && typeof original.prepareCall === 'function') {
      try { base = (await original.prepareCall(sourceProvider(), lastSourceModel, signal)).model } catch { base = undefined }
    }
    const info = Object.assign({}, base || {}, {
      provider: twinRoute,
      id: model,
      name: base && typeof base.name === 'string' && base.name.length > 0 ? base.name : 'Auto Vision',
      inputModalities: ['text', 'image']
    })
    return { model: info, stream: (options) => adapter.stream(options) }
  }
  return adapter
}

// v1.9: per-provider twin (mirrorAllEnabled mode). Mirrors EVERY model under
// the source provider, declaring inputModalities:['text','image']. Route id
// `<provider>-omni-workstation` is already filtered by the agent/request + syncTwins
// self-recursion guards.
function makePerProviderTwinAdapter(ctx, provider) {
  const twinRoute = provider + '-omni-workstation'
  const originalAdapter = () => {
    try { return ctx.llm.registration(provider).adapter } catch { return undefined }
  }
  const sourceAcceptsImages = async (model) => {
    const original = originalAdapter()
    if (original === undefined || typeof original.resolveModel !== 'function') return false
    try {
      const info = await original.resolveModel(provider, model)
      return Array.isArray(info && info.inputModalities) && info.inputModalities.includes('image')
    } catch { return false }
  }
  const rewriteImagesToMarkers = (messages) => messages.map((message) => {
    if (!message || !Array.isArray(message.content)) return message
    const result = rewriteImagesDeep(message.content, (block) => {
      const attachment = block.attachment || {}
      const id = attachment.attachmentId ?? attachment.id ?? 'unknown'
      const name = attachment.name ?? '图片'
      return [{ type: 'text', text: '[图片「' + name + '」已上传，附件 id 为「' + id + '」。当前对话模型无法直接查看图片；需要看图时' + viewImageToolHint() + '，传入 attachment_id: "' + id + '" 和具体问题。]' }]
    })
    return result.changed ? { ...message, content: result.content } : message
  })
  const adapter = {
    providerInfo() {
      const original = originalAdapter()
      let info
      try { info = original && typeof original.providerInfo === 'function' ? original.providerInfo(provider) : undefined } catch { info = undefined }
      return { id: twinRoute, name: (info && info.name ? info.name : provider) + ' + Auto Vision' }
    },
    providerRetryPolicy() {
      const original = originalAdapter()
      try { return original && typeof original.providerRetryPolicy === 'function' ? original.providerRetryPolicy(provider) : undefined } catch { return undefined }
    },
    async listModels() {
      const original = originalAdapter()
      if (original === undefined || typeof original.listModels !== 'function') return []
      try {
        const listed = await original.listModels(provider)
        return (Array.isArray(listed) ? listed : []).map((model) => ({ ...model, provider: twinRoute, inputModalities: ['text', 'image'] }))
      } catch { return [] }
    },
    async resolveModel(_provider, model) {
      const original = originalAdapter()
      if (original === undefined || typeof original.resolveModel !== 'function') throw new Error('omni-workstation: per-provider twin source not registered: ' + provider)
      const base = await original.resolveModel(provider, model)
      return { ...base, provider: twinRoute, inputModalities: ['text', 'image'] }
    },
    async *stream(options) {
      const messages = options.messages ?? []
      const model = typeof options.model === 'string' ? options.model : null
      let keepOriginalImages = false
      if (model) { try { keepOriginalImages = (await sourceAcceptsImages(model)) === true } catch { keepOriginalImages = false } }
      const rewritten = keepOriginalImages ? messages : rewriteImagesToMarkers(messages)
      yield* ctx.llm.stream({ ...options, provider, model: model || options.model, messages: rewritten })
    }
  }
  // v2.7.4: see makeTwinAdapter — agent-loop requires adapter.prepareCall.
  // Same-name metadata lookup on the source provider (per-provider twins
  // mirror every model 1:1 under identical ids).
  adapter.prepareCall = async function (_provider, model, signal) {
    const original = originalAdapter()
    let base = undefined
    if (original && typeof original.prepareCall === 'function') {
      try { base = (await original.prepareCall(provider, model, signal)).model } catch { base = undefined }
    }
    const info = Object.assign({}, base || {}, {
      provider: twinRoute,
      id: model,
      name: base && typeof base.name === 'string' && base.name.length > 0 ? base.name : String(model),
      inputModalities: ['text', 'image']
    })
    return { model: info, stream: (options) => adapter.stream(options) }
  }
  return adapter
}

// v1.9: per-mapping twin (custom list mode). ONE model with the mirrorName,
// declaring image input. stream() delegates to the FIXED
// originalProvider/originalModel (not lastSource) so the mapping is stable
// across agent turns. Route id `omni-workstation-m-<sanitized>` is filtered by the
// self-recursion guards.
function makeMappingTwinAdapter(ctx, mapping) {
  const routeId = mirrorRouteId(mirrorDisplayName(mapping))
  const displayName = mirrorDisplayName(mapping)
  const { originalProvider, originalModel } = mapping
  const originalAdapter = () => {
    try { return ctx.llm.registration(originalProvider).adapter } catch { return undefined }
  }
  const sourceAcceptsImages = async () => {
    const original = originalAdapter()
    if (original === undefined || typeof original.resolveModel !== 'function') return false
    try {
      const info = await original.resolveModel(originalProvider, originalModel)
      return Array.isArray(info && info.inputModalities) && info.inputModalities.includes('image')
    } catch { return false }
  }
  const rewriteImagesToMarkers = (messages) => messages.map((message) => {
    if (!message || !Array.isArray(message.content)) return message
    const result = rewriteImagesDeep(message.content, (block) => {
      const attachment = block.attachment || {}
      const id = attachment.attachmentId ?? attachment.id ?? 'unknown'
      const name = attachment.name ?? '图片'
      return [{ type: 'text', text: '[图片「' + name + '」已上传，附件 id 为「' + id + '」。当前对话模型无法直接查看图片；需要看图时' + viewImageToolHint() + '，传入 attachment_id: "' + id + '" 和具体问题。]' }]
    })
    return result.changed ? { ...message, content: result.content } : message
  })
  const adapter = {
    providerInfo() {
      const original = originalAdapter()
      let info
      try { info = original && typeof original.providerInfo === 'function' ? original.providerInfo(originalProvider) : undefined } catch { info = undefined }
      const base = info && info.name ? info.name : originalProvider
      return { id: routeId, name: base + ' · ' + displayName }
    },
    providerRetryPolicy() {
      const original = originalAdapter()
      try { return original && typeof original.providerRetryPolicy === 'function' ? original.providerRetryPolicy(originalProvider) : undefined } catch { return undefined }
    },
    async listModels() {
      return [{ id: displayName, name: displayName, provider: routeId, inputModalities: ['text', 'image'] }]
    },
    async resolveModel(_provider, _model) {
      return { id: displayName, provider: routeId, name: displayName, inputModalities: ['text', 'image'] }
    },
    async *stream(options) {
      const messages = options.messages ?? []
      let keepOriginalImages = false
      try { keepOriginalImages = (await sourceAcceptsImages()) === true } catch { keepOriginalImages = false }
      const rewritten = keepOriginalImages ? messages : rewriteImagesToMarkers(messages)
      yield* ctx.llm.stream({ ...options, provider: originalProvider, model: originalModel, messages: rewritten })
    }
  }
  // v2.7.4: see makeTwinAdapter — agent-loop requires adapter.prepareCall.
  // Metadata lookup targets the mapping's fixed original provider/model.
  adapter.prepareCall = async function (_provider, model, signal) {
    const original = originalAdapter()
    let base = undefined
    if (original && typeof original.prepareCall === 'function') {
      try { base = (await original.prepareCall(originalProvider, originalModel, signal)).model } catch { base = undefined }
    }
    const info = Object.assign({}, base || {}, {
      provider: routeId,
      id: model,
      name: base && typeof base.name === 'string' && base.name.length > 0 ? base.name : displayName,
      inputModalities: ['text', 'image']
    })
    return { model: info, stream: (options) => adapter.stream(options) }
  }
  return adapter
}

// v1.9: Reconcile twin routes against the live llm registry, gated on the SAME
// `shouldVlm` flag as analyze_image. Three independent modes:
//  1. autoVisionEnabled → single `auto-vision` twin (v1.8)
//  2. mirrorAllEnabled → per-provider `<provider>-omni-workstation` twins (v1.7)
//  3. !mirrorAllEnabled + mappings → per-mapping `omni-workstation-m-*` twins
// Mode 2 masks mode 3 (per-provider twins already cover every model).
async function syncTwins(ctx, cfg, shouldVlm) {
  const mc = cfg.mirrorConfig || defaultMirrorConfig()
  // Build the wanted set: routeId → spec
  const wanted = new Map()
  if (shouldVlm) {
    if (mc.autoVisionEnabled) wanted.set('auto-vision', { type: 'auto-vision' })
    if (mc.mirrorAllEnabled) {
      let providers = []
      try {
        providers = ctx.llm.listProviders()
          .map((entry) => (entry && typeof entry.id === 'string' ? entry.id : ''))
          .filter(Boolean)
      } catch { providers = [] }
      for (const provider of providers) {
        if (provider === 'auto-vision' || provider.endsWith('-omni-workstation') || provider.endsWith('-vision') || provider.startsWith('omni-workstation-m-')) continue
        wanted.set(provider + '-omni-workstation', { type: 'per-provider', provider })
      }
    }
    if (!mc.mirrorAllEnabled && Array.isArray(mc.mappings)) {
      for (const mapping of mc.mappings) {
        if (!mapping.originalModel || mapping.originalModel.length === 0) continue
        if (!mapping.originalProvider || mapping.originalProvider.length === 0) continue
        wanted.set(mirrorRouteId(mirrorDisplayName(mapping)), { type: 'mapping', mapping })
      }
    }
  }
  // v1.8: initialize lastSourceProvider if null (needed for auto-vision)
  if (mc.autoVisionEnabled && shouldVlm && lastSourceProvider === null) {
    let providers = []
    try {
      providers = ctx.llm.listProviders()
        .map((entry) => (entry && typeof entry.id === 'string' ? entry.id : ''))
        .filter(Boolean)
    } catch { providers = [] }
    for (const provider of providers) {
      if (provider === 'auto-vision' || provider.endsWith('-omni-workstation') || provider.endsWith('-vision') || provider.startsWith('omni-workstation-m-')) continue
      lastSourceProvider = provider
      break
    }
    if (lastSourceProvider !== null) {
      try {
        const adapter = ctx.llm.registration(lastSourceProvider).adapter
        const models = await adapter.listModels(lastSourceProvider)
        const first = Array.isArray(models) && models.length > 0 ? models[0] : null
        lastSourceModel = first && (first.id || first.name) ? (first.id || first.name) : null
      } catch { lastSourceModel = null }
    }
  }
  // Dispose twins no longer wanted
  for (const [routeId, held] of [...twinHandles.entries()]) {
    if (!wanted.has(routeId)) {
      try { held.handle() } catch { /* dispose best-effort */ }
      twinHandles.delete(routeId)
    }
  }
  // Register wanted twins not yet registered
  for (const [routeId, spec] of wanted) {
    if (twinHandles.has(routeId)) continue
    try {
      let handle = null
      if (spec.type === 'auto-vision') {
        if (lastSourceProvider === null) continue // can't register yet
        handle = ctx.llm.registerAdapter(['auto-vision'], makeTwinAdapter(ctx, lastSourceProvider))
      } else if (spec.type === 'per-provider') {
        handle = ctx.llm.registerAdapter([routeId], makePerProviderTwinAdapter(ctx, spec.provider))
      } else if (spec.type === 'mapping') {
        handle = ctx.llm.registerAdapter([routeId], makeMappingTwinAdapter(ctx, spec.mapping))
      }
      if (handle) {
        ctx.effect(() => handle, 'omni-workstation: twin ' + routeId)
        twinHandles.set(routeId, { handle })
      }
    } catch (e) {
      ctx.logger?.warn('omni-workstation: twin %s failed: %s', routeId, e && e.message ? e.message : String(e))
    }
  }
}

async function syncToolRegistration() {
  if (!appCtx) return
  const cfg = await loadConfig(appCtx)
  // VLM tool (existing logic, unchanged)
  const shouldVlm = isVlmLive(cfg)
  // Auto-vision twin routes follow the same gate as analyze_image. A failure
  // here must NOT break the tool registration below.
  try {
    await syncTwins(appCtx, cfg, shouldVlm)
  } catch (e) {
    appCtx.logger?.warn('omni-workstation: syncTwins failed: %s', e && e.message ? e.message : String(e))
  }
  // v2.19: the cap is part of the model-facing description, so a changed
  // setting re-registers the tool. enforce() still reads the live config.
  const analyzeMax = clampAnalyzeImageMaxCount((cfg.globalConfig || {}).analyzeImageMaxCount)
  const analyzeSig = shouldVlm ? String(analyzeMax) : ''
  if (shouldVlm && (!toolVisible || analyzeSig !== analyzeMaxSeen)) {
    if (toolDisposer) { try { toolDisposer() } catch { /* best-effort */ } }
    toolDisposer = appCtx.tools.register(buildAnalyzeToolDef(analyzeMax))
    toolVisible = true
    analyzeMaxSeen = analyzeSig
  } else if (!shouldVlm && toolVisible) {
    if (toolDisposer) {
      toolDisposer()
      toolDisposer = null
    }
    toolVisible = false
    analyzeMaxSeen = ''
  }
  // v2.12: analyze_media (video/audio) — register ONLY when at least one valid
  // card has its video or audio modality switch on. No such card => 0 token
  // (schema not injected). Re-evaluated on every config change, so a switch
  // turning off unregisters the tool. Per-call card routing (skip non-modality
  // and non-carrying protocols; never use fallbackConfig) is done by askMedia.
  // v2.13: while STT is configured, analyze_media's description flips to
  // video-only — signature-based re-registration (mirrors the imggen block)
  // so the injected schema follows the flag. STT off => 'nostt' => the
  // byte-identical original description.
  // v2.13.1: STT on also excludes audio-ONLY cards from the gate (transcribe
  // takes over audio entirely; an audio-only registration would be a dead
  // tool). Cards with video:true keep analyze_media either way.
  const mediaStt = isSttLive(cfg)
  const shouldMedia = isMediaLive(cfg)
  const mediaSig = shouldMedia ? (mediaStt ? 'stt' : 'nostt') : ''
  if (shouldMedia && (!mediaVisible || mediaSig !== mediaSigSeen)) {
    if (mediaDisposer) { try { mediaDisposer() } catch { /* best-effort */ } }
    mediaDisposer = appCtx.tools.register(buildMediaToolDef(mediaStt))
    mediaVisible = true
    mediaSigSeen = mediaSig
  } else if (!shouldMedia && mediaVisible) {
    if (mediaDisposer) {
      try { mediaDisposer() } catch { /* best-effort */ }
      mediaDisposer = null
    }
    mediaVisible = false
    mediaSigSeen = ''
  }
  // imggen tool (v2.6: description is provider-dependent — re-register when
  // the comfy mode flips so the ComfyUI-only guidance is injected only for it)
  const shouldImggen = isImggenLive(cfg)
  const comfyMode = shouldImggen && (cfg.imggenConfig || {}).provider === 'comfyui'
  if (shouldImggen && (!imggenVisible || imggenComfyMode !== comfyMode)) {
    if (imggenDisposer) { try { imggenDisposer() } catch { /* best-effort */ } }
    imggenDisposer = appCtx.tools.register(buildImggenToolDef(comfyMode))
    imggenVisible = true
    imggenComfyMode = comfyMode
  } else if (!shouldImggen && imggenVisible) {
    if (imggenDisposer) {
      imggenDisposer()
      imggenDisposer = null
    }
    imggenVisible = false
    imggenComfyMode = false
  }
  // video tools (v2.11): per-card registration — each valid card gets its own
  // tool with a closure-captured config. 0 token cost when no valid cards.
  for (const card of (cfg.videoCards || [])) {
    const valid = isVideoLive(cfg) && card.enabled !== false && isVideoConfigValid(card.config)
    const sig = valid ? (card.id + '|' + card.toolName + '|' + card.description + '|' + card.enabled + '|' + (card.config && card.config.adapterCode || '') + '|' + JSON.stringify(card.config)) : ''
    if (valid && videoCardSigMap[card.id] !== sig) {
      const idx = videoDisposers.findIndex(d => d._cardId === card.id)
      if (idx >= 0) { try { videoDisposers[idx]() } catch {} videoDisposers.splice(idx, 1) }
      const disposer = (() => { try { return appCtx.tools.register(buildVideoToolDef(card.config, card.toolName, card.description, card.type)) } catch (e) { console.warn('[omni] video tool register failed:', card.toolName, e.message); return null } })()
      if (disposer) { disposer._cardId = card.id; videoDisposers.push(disposer); videoCardSigMap[card.id] = sig }
    } else if (!valid && videoCardSigMap[card.id]) {
      const idx = videoDisposers.findIndex(d => d._cardId === card.id)
      if (idx >= 0) { try { videoDisposers[idx]() } catch {} videoDisposers.splice(idx, 1) }
      delete videoCardSigMap[card.id]
    }
  }
  for (let i = videoDisposers.length - 1; i >= 0; i--) {
    if (!cfg.videoCards || !cfg.videoCards.find(c => c.id === videoDisposers[i]._cardId)) {
      try { videoDisposers[i]() } catch {} videoDisposers.splice(i, 1)
    }
  }
  videoVisible = videoDisposers.length > 0
  // voice tools (v2.9): speak + clone_voice registered ONLY when the module
  // switch is ON, TTS sub-switch is ON, and the voice config is valid.
  // Switch OFF / sub-switch OFF / invalid config => 0 token cost.
  const shouldVoice = isVoiceLive(cfg)
  // v2.9.7: include provider in the sig so mimo↔minimax flips re-register.
  const voiceSig = shouldVoice ? [cfg.voiceConfig.provider, cfg.voiceConfig.model, cfg.voiceConfig.voiceId, cfg.voiceConfig.voiceSamplePath].join('|') : ''
  if (shouldVoice && (!voiceVisible || voiceSig !== voiceSigSeen)) {
    if (voiceDisposer) { try { voiceDisposer() } catch { /* best-effort */ } }
    if (cloneDisposer) { try { cloneDisposer() } catch { /* best-effort */ } }
    const vp = cfg.voiceConfig.provider
    // v2.10: provider-gated registration — speak registered for ALL 7 providers;
    // clone_voice registered for mimo+minimax+doubao+indextts+gptsovits+voxcpm(clone mode only).
    //   speak       -> mimo (runMimoTts) | minimax (runMinimaxTts) | doubao (runDoubaoTts)
    //                  | indextts (runIndexTts) | gptsovits (runGptSovits) | voxcpm (runVoxCpm) | tts-webui (runTtsWebui)
    //   clone_voice -> mimo (inline) | minimax (doMinimaxClone) | doubao (doDoubaoClone)
    //                  | indextts (doIndexTtsClone) | gptsovits (inline) | voxcpm (doVoxCpmClone, clone mode only)
    // tts-webui: no clone_voice registered (OpenAI speech protocol has no clone endpoint).
    // doubao/indextts/voxcpm/gptsovits/tts-webui: no voice tools registered when module disabled.
    voiceDisposer = (vp === 'mimo' || vp === 'minimax' || vp === 'doubao' || vp === 'indextts' || vp === 'gptsovits' || vp === 'voxcpm' || vp === 'tts-webui') ? appCtx.tools.register(buildSpeakToolDef(cfg.voiceConfig)) : null
    cloneDisposer = (vp === 'mimo' || vp === 'minimax' || vp === 'doubao' || vp === 'indextts' || vp === 'gptsovits' || (vp === 'voxcpm' && cfg.voiceConfig.mode === 'clone')) ? appCtx.tools.register(buildCloneVoiceToolDef(cfg.voiceConfig)) : null
    voiceVisible = true
    cloneVisible = true
    voiceSigSeen = voiceSig
  } else if (!shouldVoice && voiceVisible) {
    if (voiceDisposer) { try { voiceDisposer() } catch { /* best-effort */ } voiceDisposer = null }
    if (cloneDisposer) { try { cloneDisposer() } catch { /* best-effort */ } cloneDisposer = null }
    voiceVisible = false
    cloneVisible = false
    voiceSigSeen = ''
  }
  // v2.13: transcribe tool (STT) — registered ONLY when the voice module
  // switch is ON, the STT sub-switch is ON, and the STT config is valid.
  // Switch OFF / sub-switch OFF / invalid config => 0 token cost.
  // sttSig deliberately excludes endpoint/apiKey (same policy as voiceSig);
  // model is embedded in the tool description so it must be in the sig.
  const shouldStt = isSttLive(cfg)
  const sttSig = shouldStt ? [cfg.voiceConfigStt.provider, cfg.voiceConfigStt.model, cfg.voiceConfigStt.outputMode, cfg.voiceConfigStt.language].join('|') : ''
  if (shouldStt && (!sttVisible || sttSig !== sttSigSeen)) {
    if (sttDisposer) { try { sttDisposer() } catch { /* best-effort */ } }
    sttDisposer = appCtx.tools.register(buildTranscribeToolDef(cfg.voiceConfigStt))
    sttVisible = true
    sttSigSeen = sttSig
  } else if (!shouldStt && sttVisible) {
    if (sttDisposer) { try { sttDisposer() } catch { /* best-effort */ } sttDisposer = null }
    sttVisible = false
    sttSigSeen = ''
  }
  // vision toolkit tools (independent of vlmEnabled: local-only tools work
  // with no cards; ocr/detect are only registered when a VLM channel exists).
  // v2.2: master switch on → each tool registered only when its individual
  // toggle is on; changing an individual toggle re-registers immediately.
  // v2.15: toolkitToolNames() is the single source of truth for the tool set.
  const expectedNames = toolkitToolNames(cfg)
  if (expectedNames.length > 0) {
    const names = expectedNames.slice().sort().join(',')
    if (!visionToolsVisible || names !== visionToolDefNames) {
      for (const dispose of visionToolDisposers) {
        try { dispose() } catch { /* best-effort */ }
      }
      visionToolDisposers = []
      try {
        visionToolDisposers = buildVisionToolDefs({
          getCtx: () => appCtx,
          loadConfig,
          resolveImage,
          askVlm,
          sniffMediaKind,
          mediaMimeFor
        }).filter((def) => expectedNames.includes(def.name))
          .map((def) => appCtx.tools.register(def))
        visionToolDefNames = names
        visionToolsVisible = true
      } catch (e) {
        appCtx.logger?.warn('omni-workstation: vision toolkit registration failed: %s', e && e.message ? e.message : String(e))
        visionToolDisposers = []
        visionToolDefNames = ''
        visionToolsVisible = false
      }
    }
  } else if (visionToolsVisible) {
    for (const dispose of visionToolDisposers) {
      try { dispose() } catch { /* best-effort */ }
    }
    visionToolDisposers = []
    visionToolDefNames = ''
    visionToolsVisible = false
  }
}

// ---------- config patching ----------
function applyPatch(cfg, patch) {
  const c = normalizeConfig(cfg)
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  if (p.retryCount !== undefined) c.retryCount = Number(p.retryCount)
  if (p.vlmEnabled !== undefined) c.vlmEnabled = p.vlmEnabled === true
  if (p.imggenEnabled !== undefined) c.imggenEnabled = p.imggenEnabled === true
  // v2.8: video module switch (default OFF — tool/schema injected only when ON)
  if (p.videoEnabled !== undefined) c.videoEnabled = p.videoEnabled === true
  // v2.11.1: card limit + slash-command builder switch
  if (p.videoCardLimit !== undefined) c.videoCardLimit = clampVideoCardLimit(p.videoCardLimit)
  if (p.videoBuilderEnabled !== undefined) c.videoBuilderEnabled = p.videoBuilderEnabled === true
  if (p.visionToolsEnabled !== undefined) c.visionToolsEnabled = p.visionToolsEnabled === true
    if (p.visionToolToggle && p.visionToolToggle.tool && VISION_TOOL_NAMES.includes(p.visionToolToggle.tool)) {
      if (!c.visionToolToggles) c.visionToolToggles = {}
      c.visionToolToggles[p.visionToolToggle.tool] = p.visionToolToggle.value === true
    }
  if (p.imggenReset === true) c.imggenConfig = defaultImggenConfig()
  // v2.11: video card CRUD (replaces old videoConfig/videoPresets handlers)
  // v2.11.1: hard limit from config (default 10, max 10) — physical gate for
  // UI adds AND AI slash-command builds.
  const VIDEO_CARD_FIELDS = ['enabled', 'collapsed', 'name', 'type', 'toolName', 'description']
  const videoLimit = clampVideoCardLimit(c.videoCardLimit)
  if (p.videoCardAdd) {
    const a = p.videoCardAdd
    if ((c.videoCards || []).length >= videoLimit) throw new Error('视频卡片已达上限（' + videoLimit + '），请先删除不需要的卡片')
    const toolName = typeof a.toolName === 'string' && a.toolName.length > 0 ? a.toolName : 'generate_video'
    for (const card of (c.videoCards || [])) { if (card.toolName === toolName) throw new Error('工具名称已存在：' + toolName) }
    const id = genId()
    // 新卡片加入共享预设池（跨卡片共用）；activePreset 默认指向共享池第一个
    const sharedVp = (c.videoPresets || [])
    const activeVp = sharedVp.length > 0 ? sharedVp[0] : { id: genPresetId(), name: '默认', config: defaultVideoConfig() }
    if (sharedVp.length === 0) c.videoPresets = [activeVp]
    c.videoCards = (c.videoCards || []).concat([{ id, name: typeof a.name === 'string' && a.name.length > 0 ? String(a.name).slice(0, 60) : 'Video Card', type: typeof a.type === 'string' ? a.type.trim().slice(0, 30) : '', toolName, description: typeof a.description === 'string' ? a.description : '', enabled: true, collapsed: false, source: 'user', config: JSON.parse(JSON.stringify(activeVp.config)), activePreset: activeVp.id }])
  }
  // v2.11.1: AI slash-command card add — same limit + uniqueness gate, marked
  // source:'ai' so the settings UI shows the AI badge and hides the preset bar.
  if (p.videoCardAddAi) {
    const a = p.videoCardAddAi
    if ((c.videoCards || []).length >= videoLimit) throw new Error('视频卡片已达上限（' + videoLimit + '），无法注入新的自定义视频工具。请先删除不需要的卡片后再构建。')
    const toolName = typeof a.toolName === 'string' && a.toolName.trim().length > 0 ? a.toolName.trim() : ''
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(toolName)) throw new Error('工具名称非法（需以字母开头，仅字母数字下划线）：' + toolName)
    for (const card of (c.videoCards || [])) { if (card.toolName === toolName) throw new Error('工具名称已存在：' + toolName) }
    const rawCfg = (a.config && typeof a.config === 'object' && !Array.isArray(a.config)) ? a.config : {}
    const protocol = typeof rawCfg.protocol === 'string' ? rawCfg.protocol : 'openai-videos'
    if (!VIDEO_PROTOCOLS.includes(protocol)) throw new Error('未知协议：' + protocol)
    let cardConfig = normalizeVideoConfig(Object.assign({}, rawCfg, { provider: 'custom', protocol }))
    if (protocol === CUSTOM_ADAPTER_PROTOCOL) {
      const v = validateCustomAdapter(cardConfig.adapterCode)
      if (!v.ok) throw new Error('adapterCode 无效：' + v.error)
    }
    if (!isVideoConfigValid(cardConfig)) {
      throw new Error('视频配置无效：请检查 endpoint/apiKey/model/adapterCode（custom-adapter 仅要求 endpoint + 合法 adapterCode）')
    }
    // AI cards do not use the shared preset pool (avoids preset overwriting
    // custom adapter config). Keep a dangling empty activePreset reference.
    c.videoCards = (c.videoCards || []).concat([{
      id: genId(),
      name: typeof a.name === 'string' && a.name.trim().length > 0 ? String(a.name).trim().slice(0, 60) : 'AI 视频模型',
      type: typeof a.type === 'string' ? a.type.trim().slice(0, 30) : 't2v',
      toolName,
      description: typeof a.description === 'string' ? String(a.description).slice(0, 500) : '',
      enabled: true,
      collapsed: false,
      source: 'ai',
      config: cardConfig,
      activePreset: ''
    }])
  }
  if (p.videoCardDelete && typeof p.videoCardDelete === 'string') c.videoCards = (c.videoCards || []).filter((card) => card.id !== p.videoCardDelete)
  if (p.videoCardPatch && p.videoCardPatch.id) {
    const card = (c.videoCards || []).find((card) => card.id === p.videoCardPatch.id)
    if (card) {
      const { field, value } = p.videoCardPatch
      if (VIDEO_CARD_FIELDS.includes(field)) {
        if (field === 'enabled') card.enabled = value !== false
        else if (field === 'collapsed') card.collapsed = value === true
        else if (field === 'name') card.name = String(value || '').slice(0, 60)
        else if (field === 'type') card.type = typeof value === 'string' ? value.trim().slice(0, 30) : 'general'
        else if (field === 'toolName') card.toolName = String(value || '').trim()
        else if (field === 'description') card.description = String(value || '')
      } else { applyVideoConfigField(card.config, field, value) }
    }
  }
  // v2.12.1: 编辑弹窗整卡保存 —— videoCardPatchName/Type/ToolName/Desc 与 videoCardPatch.id 同提交
  if (p.videoCardPatch && p.videoCardPatch.id && (p.videoCardPatchName !== undefined || p.videoCardPatchType !== undefined || p.videoCardPatchToolName !== undefined || p.videoCardPatchDesc !== undefined)) {
    const editCard = (c.videoCards || []).find((card) => card.id === p.videoCardPatch.id)
    if (editCard) {
      if (p.videoCardPatchName !== undefined) editCard.name = String(p.videoCardPatchName || '').slice(0, 60)
      if (p.videoCardPatchType !== undefined) editCard.type = typeof p.videoCardPatchType === 'string' ? p.videoCardPatchType.trim().slice(0, 30) : ''
      if (p.videoCardPatchToolName !== undefined) {
        const tn = String(p.videoCardPatchToolName || '').trim()
        if ((c.videoCards || []).some((oc) => oc.id !== editCard.id && oc.toolName === tn)) throw new Error('工具名称已存在：' + tn)
        editCard.toolName = tn
      }
      if (p.videoCardPatchDesc !== undefined) editCard.description = String(p.videoCardPatchDesc || '')
    }
  }
  // v2.12: 以下预设操作均作用于顶层共享池 c.videoPresets（跨卡片共用同一套快照）
  if (p.videoCardPresetSwitch && p.videoCardPresetSwitch.cardId) {
    const card = (c.videoCards || []).find((card) => card.id === p.videoCardPresetSwitch.cardId)
    const preset = (c.videoPresets || []).find((pr) => pr.id === p.videoCardPresetSwitch.presetId)
    // v2.12.3: 读取预设不改变「仅显示视频模型」开关（UI 状态，不随快照走）
    if (card && preset) {
      const keepFilter = card.config && card.config.filterVideoModels !== false
      card.activePreset = preset.id
      card.config = JSON.parse(JSON.stringify(preset.config))
      card.config.filterVideoModels = keepFilter
    }
  }
  if (p.videoCardPresetAdd && p.videoCardPresetAdd.cardId) {
    const card = (c.videoCards || []).find((card) => card.id === p.videoCardPresetAdd.cardId)
    if (card) {
      c.videoPresets = c.videoPresets || []
      let mx = 0; for (const pr of c.videoPresets) { const m = /^新预设(?:\s(\d+))?$/.exec(pr.name || ''); if (m) mx = Math.max(mx, m[1] ? Number(m[1]) : 1) }
      const np = { id: genPresetId(), name: '新预设 ' + (mx + 1), config: defaultVideoConfig() }
      c.videoPresets = c.videoPresets.concat([np])
      const keepFilterAdd = card.config && card.config.filterVideoModels !== false
      card.activePreset = np.id
      card.config = JSON.parse(JSON.stringify(np.config))
      card.config.filterVideoModels = keepFilterAdd
    }
  }
  if (p.videoCardPresetDelete && p.videoCardPresetDelete.cardId) {
    const delId = p.videoCardPresetDelete.presetId
    c.videoPresets = (c.videoPresets || []).filter((pr) => pr.id !== delId)
    if (c.videoPresets.length === 0) { const dp = { id: genPresetId(), name: '默认', config: defaultVideoConfig() }; c.videoPresets = [dp] }
    // 修复所有卡片的 activePreset 引用：若指向被删预设或已不存在，重置为共享池第一个
    for (const cc of (c.videoCards || [])) {
      if (cc.activePreset === delId || !c.videoPresets.some((pr) => pr.id === cc.activePreset)) {
        const keepFilterDel = cc.config && cc.config.filterVideoModels !== false
        cc.activePreset = c.videoPresets[0].id
        cc.config = JSON.parse(JSON.stringify(c.videoPresets[0].config))
        cc.config.filterVideoModels = keepFilterDel
      }
    }
  }
  if (p.videoCardPresetRename && p.videoCardPresetRename.cardId) {
    const card = (c.videoCards || []).find((card) => card.id === p.videoCardPresetRename.cardId)
    if (card) { const ap = (c.videoPresets || []).find((pr) => pr.id === card.activePreset); if (ap) ap.name = String(p.videoCardPresetRename.name || '').slice(0, 60) }
  }
  if (p.saveVideoCardPreset && p.saveVideoCardPreset.cardId) {
    const card = (c.videoCards || []).find((card) => card.id === p.saveVideoCardPreset.cardId)
    if (card) { const ap = (c.videoPresets || []).find((pr) => pr.id === card.activePreset); if (ap) ap.config = JSON.parse(JSON.stringify(card.config)) }
  }
  if (p.videoReset && typeof p.videoReset === 'object' && p.videoReset.cardId) { const card = (c.videoCards || []).find((card) => card.id === p.videoReset.cardId); if (card) card.config = defaultVideoConfig() }
  // v2.12.1: 自定义类型快照（添加/编辑弹窗的类型菜单持久化）
  // v2.12.2: 自定义类型 upsert —— 字符串=仅登记名称（保留既有配置）；对象={name,toolName,description} 整体保存
  if (p.videoCustomTypeAdd !== undefined && p.videoCustomTypeAdd !== null) {
    c.videoCustomTypes = c.videoCustomTypes || []
    const isObj = typeof p.videoCustomTypeAdd === 'object' && !Array.isArray(p.videoCustomTypeAdd)
    const nm = String(isObj ? (p.videoCustomTypeAdd.name || '') : p.videoCustomTypeAdd).trim().slice(0, 30)
    if (nm.length > 0) {
      const entry = isObj
        ? { name: nm, toolName: String(p.videoCustomTypeAdd.toolName || '').trim().slice(0, 60), description: String(p.videoCustomTypeAdd.description || '').slice(0, 300) }
        : { name: nm, toolName: '', description: '' }
      const idx = c.videoCustomTypes.findIndex((s) => (typeof s === 'string' ? s : (s && s.name)) === nm)
      if (idx < 0) c.videoCustomTypes = c.videoCustomTypes.concat([entry])
      else if (isObj) c.videoCustomTypes[idx] = entry
    }
  }
  if (typeof p.videoCustomTypeDelete === 'string' && p.videoCustomTypeDelete.trim().length > 0) {
    c.videoCustomTypes = (c.videoCustomTypes || []).filter((s) => (typeof s === 'string' ? s : (s && s.name)) !== p.videoCustomTypeDelete)
  }
  // v2.8.1: voice toggles
  if (p.voiceEnabled !== undefined) c.voiceEnabled = p.voiceEnabled === true
  if (p.ttsEnabled !== undefined) c.ttsEnabled = p.ttsEnabled === true
  if (p.sttEnabled !== undefined) c.sttEnabled = p.sttEnabled === true
  // v2.9.1: voice config patch — namespaced by active subtab (TTS/STT presets independent)
  const vst = p.voiceSubtab === 'stt' ? 'Stt' : ''
  const vcKey = 'voiceConfig' + vst
  const vpKey = 'voicePresets' + vst
  const vaKey = 'activeVoicePreset' + vst
  if (p.voiceReset === true) c[vcKey] = (vst === 'Stt' ? defaultSttConfig() : defaultVoiceConfig())
  if (p.voiceConfig) {
    if (p.voiceConfig === 'reset' || p.voiceConfig.reset === true) {
      c[vcKey] = (vst === 'Stt' ? defaultSttConfig() : defaultVoiceConfig())
    } else if (p.voiceConfig.field && p.voiceConfig.value !== undefined) {
      const { field, value } = p.voiceConfig
      if (vst === 'Stt') {
        // ---- STT namespace: openai-stt protocol, no voiceId reset ----
        if (field === 'provider' && STT_PROVIDER_IDS.includes(value)) {
          c[vcKey].provider = value
          const vmeta = STT_PROVIDERS[value]
          if (vmeta) {
            c[vcKey].protocol = vmeta.protocol
            if (vmeta.fixedUrl) c[vcKey].endpoint = vmeta.endpoint
            else if (!vmeta.fixedUrl && !String(c[vcKey].endpoint || '').trim()) c[vcKey].endpoint = vmeta.endpoint
            c[vcKey].model = (vmeta.models && vmeta.models[0]) || ''
          }
        } else if (field === 'endpoint') c[vcKey].endpoint = String(value || '').trim()
        else if (field === 'model') c[vcKey].model = String(value || '').trim()
        else if (field === 'apiKey') {
          if (typeof value === 'string' && value.length > 0) c[vcKey].apiKey = value
          else if (value === null) c[vcKey].apiKey = ''
        } else if (field === 'timeoutMs') c[vcKey].timeoutMs = clampTimeout(value, 120000)
        else if (field === 'retryCount') c[vcKey].retryCount = Math.max(1, Math.min(Math.floor(Number(value) || 1), 10))
        else if (field === 'language') c[vcKey].language = String(value || '').trim()
        else if (field === 'outputMode' && STT_OUTPUT_MODES.includes(value)) c[vcKey].outputMode = value
        else if (field === 'hotwords') c[vcKey].hotwords = String(value || '')
        else if (field === 'extraParams') c[vcKey].extraParams = String(value || '')
      } else if (field === 'provider' && VOICE_PROVIDER_IDS.includes(value)) {
        c[vcKey].provider = value
        const vmeta = VOICE_PROVIDERS[value]
        if (vmeta) {
          c[vcKey].protocol = vmeta.protocol
          if (vmeta.fixedUrl) c[vcKey].endpoint = vmeta.endpoint
          else if (!vmeta.fixedUrl && !String(c[vcKey].endpoint || '').trim()) c[vcKey].endpoint = vmeta.endpoint
        }
        // v2.9.7: reset voiceId to provider-appropriate default on provider switch.
        // minimax is EXCLUDED — its voiceId may be a user-cloned voice_id
        // (from clone_voice / panel clone), and runMinimaxTts throws on empty voiceId.
        if (value === 'mimo') c[vcKey].voiceId = 'mimo_default'
        else if (value === 'doubao') c[vcKey].voiceId = 'zh_female_vv_uranus_bigtts'
        else if (value !== 'minimax') c[vcKey].voiceId = ''
        // minimax: voiceId untouched (preserve cloned voice_id)
        // v2.9.8: also reset model to provider-appropriate default — prevents
        // stale mimo model (mimo-v2.5-tts-voiceclone) leaking into doubao (needs
        // seed-tts-2.0) or minimax (needs speech-2.8-hd) on provider switch.
        if (value === 'mimo') c[vcKey].model = 'mimo-v2.5-tts'
        else if (value === 'minimax') c[vcKey].model = 'speech-2.8-hd'
        else if (value === 'doubao') c[vcKey].model = 'seed-tts-2.0'
        else c[vcKey].model = ''
      } else if (field === 'protocol' && VOICE_PROTOCOLS.includes(value)) c[vcKey].protocol = value
      else if (field === 'endpoint') c[vcKey].endpoint = String(value || '').trim()
      else if (field === 'model') c[vcKey].model = String(value || '').trim()
      else if (field === 'voiceId') c[vcKey].voiceId = String(value || '').trim()
      else if (field === 'apiKey') {
        if (typeof value === 'string' && value.length > 0) c[vcKey].apiKey = value
        else if (value === null) c[vcKey].apiKey = ''
      } else if (field === 'timeoutMs') c[vcKey].timeoutMs = clampTimeout(value, 120000)
      else if (field === 'styleInstruction') c[vcKey].styleInstruction = String(value || '').trim()
      else if (field === 'singMode') c[vcKey].singMode = value === true
      else if (field === 'optimizeText') c[vcKey].optimizeText = value === true
      else if (field === 'voiceSamplePath') c[vcKey].voiceSamplePath = String(value || '').trim()
      else if (field === 'outputFormat' && typeof value === 'string') c[vcKey].outputFormat = value.trim()
      else if (field === 'streamOutput') c[vcKey].streamOutput = value === true
      else if (field === 'filterVoiceModels') c[vcKey].filterVoiceModels = value === true
      else if (field === 'retryCount') c[vcKey].retryCount = Math.max(1, Math.min(Math.floor(Number(value) || 1), 10))
      else if (field === 'appId') c[vcKey].appId = String(value || '').trim()
      else if (field === 'accessKey') c[vcKey].accessKey = String(value || '').trim()
      else if (field === 'emoStrategy') c[vcKey].emoStrategy = String(value || '').trim()
      else if (field === 'emoWeight') c[vcKey].emoWeight = String(value || '').trim()
      else if (field === 'mode' && (value === 'clone' || value === 'design')) c[vcKey].mode = value
      else if (field === 'region' && (value === 'cn' || value === 'global')) c[vcKey].region = value
      else if (field === 'apiVersion' && (value === 'v1' || value === 'v3')) c[vcKey].apiVersion = value
    }
  }
  // v2.11: add saveVoicePreset op (manual snapshot — replaces old auto-sync mirror; subtab from p.saveVoicePreset)
  if (p.saveVoicePreset && typeof p.saveVoicePreset === 'string') {
    const sub = p.saveVoicePreset
    const sVpKey = sub === 'stt' ? 'voicePresetsStt' : 'voicePresets'
    const sVcKey = sub === 'stt' ? 'voiceConfigStt' : 'voiceConfig'
    const sVaKey = sub === 'stt' ? 'activeVoicePresetStt' : 'activeVoicePreset'
    const ap = (c[sVpKey] || []).find((pr) => pr.id === c[sVaKey])
    if (ap) ap.config = JSON.parse(JSON.stringify(c[sVcKey]))
  }
  // ---- voice preset management (v2.8.1, namespaced by subtab) ----
  if (p.voicePresetSwitch && typeof p.voicePresetSwitch === 'string') {
    const target = (c[vpKey] || []).find((pr) => pr.id === p.voicePresetSwitch)
    if (target) {
      c[vaKey] = target.id
      c[vcKey] = Object.assign({}, (vst === 'Stt' ? normalizeSttConfig(target.config) : target.config))
    }
  }
  if (p.voicePresetAdd === true) {
    let max = 0
    for (const pr of (c[vpKey] || [])) {
      const m = /^新预设(?:\s(\d+))?$/.exec(pr.name || '')
      if (m) max = Math.max(max, m[1] ? Number(m[1]) : 1)
    }
    const np = { id: genPresetId(), name: '新预设 ' + (max + 1), config: vst === 'Stt' ? defaultSttConfig() : defaultVoiceConfig() }
    c[vpKey] = (c[vpKey] || []).concat([np])
    c[vaKey] = np.id
    c[vcKey] = Object.assign({}, np.config)
  }
  if (p.voicePresetDelete && typeof p.voicePresetDelete === 'string') {
    c[vpKey] = (c[vpKey] || []).filter((pr) => pr.id !== p.voicePresetDelete)
    if (c[vpKey].length === 0) {
      const dp = { id: genPresetId(), name: '默认', config: vst === 'Stt' ? defaultSttConfig() : defaultVoiceConfig() }
      c[vpKey] = [dp]
      c[vaKey] = dp.id
      c[vcKey] = Object.assign({}, dp.config)
    } else {
      if (c[vaKey] === p.voicePresetDelete || !c[vpKey].some((pr) => pr.id === c[vaKey])) {
        c[vaKey] = c[vpKey][0].id
      }
      const active = c[vpKey].find((pr) => pr.id === c[vaKey])
      if (active) c[vcKey] = Object.assign({}, active.config)
    }
  }
  if (p.voicePresetRename && typeof p.voicePresetRename === 'string') {
    const vp = (c[vpKey] || []).find((pr) => pr.id === c[vaKey])
    if (vp) vp.name = String(p.voicePresetRename).slice(0, 60)
  }
  // ---- voice library management (v2.8.1) ----
  if (p.voiceLibraryAdd) {
    const entry = {
      id: typeof p.voiceLibraryAdd.id === 'string' ? p.voiceLibraryAdd.id : 'vl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
      name: typeof p.voiceLibraryAdd.name === 'string' ? p.voiceLibraryAdd.name : '未命名',
      provider: typeof p.voiceLibraryAdd.provider === 'string' ? p.voiceLibraryAdd.provider : 'mimo',
      type: typeof p.voiceLibraryAdd.type === 'string' ? p.voiceLibraryAdd.type : 'clone',
      samplePath: typeof p.voiceLibraryAdd.samplePath === 'string' ? p.voiceLibraryAdd.samplePath : '',
      createdAt: typeof p.voiceLibraryAdd.createdAt === 'number' ? p.voiceLibraryAdd.createdAt : Date.now()
    }
    c.voiceLibrary = (c.voiceLibrary || []).concat([entry])
  }
  if (p.voiceLibraryRemove && typeof p.voiceLibraryRemove === 'string') {
    c.voiceLibrary = (c.voiceLibrary || []).filter((e) => e.id !== p.voiceLibraryRemove)
  }
  // ---- doubao clone preset management (v2.9.9, shared across voice config presets) ----
  if (typeof c.doubaoClonePresets !== 'object' || !Array.isArray(c.doubaoClonePresets)) c.doubaoClonePresets = [{ id: 'dcp_' + Date.now().toString(36), name: '默认', speakerId: '', refAudioPath: '', cloneModel: 'seed-icl-2.0', appId: '', accessToken: '', apiVersion: 'v1' }]
  if (typeof c.activeDoubaoClonePreset !== 'string' || !c.doubaoClonePresets.some((pr) => pr.id === c.activeDoubaoClonePreset)) c.activeDoubaoClonePreset = c.doubaoClonePresets[0].id
  if (p.doubaoClonePresetSwitch && typeof p.doubaoClonePresetSwitch === 'string') {
    if (c.doubaoClonePresets.some((pr) => pr.id === p.doubaoClonePresetSwitch)) c.activeDoubaoClonePreset = p.doubaoClonePresetSwitch
  }
  if (p.doubaoClonePresetAdd === true) {
    // v2.9.11: copy appId/accessToken from current active preset
    const cur = (c.doubaoClonePresets || []).find((pr) => pr.id === c.activeDoubaoClonePreset) || {}
    const np = { id: 'dcp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4), name: '新预设 ' + ((c.doubaoClonePresets || []).length + 1), speakerId: '', refAudioPath: '', cloneModel: 'seed-icl-2.0', appId: cur.appId || '', accessToken: cur.accessToken || '', apiKey: cur.apiKey || '', apiVersion: cur.apiVersion || 'v1' }
    c.doubaoClonePresets = (c.doubaoClonePresets || []).concat([np])
    c.activeDoubaoClonePreset = np.id
  }
  if (p.doubaoClonePresetDelete && typeof p.doubaoClonePresetDelete === 'string') {
    c.doubaoClonePresets = (c.doubaoClonePresets || []).filter((pr) => pr.id !== p.doubaoClonePresetDelete)
    if (c.doubaoClonePresets.length === 0) { const dp = { id: 'dcp_' + Date.now().toString(36), name: '默认', speakerId: '', refAudioPath: '', cloneModel: 'seed-icl-2.0' }; c.doubaoClonePresets = [dp]; c.activeDoubaoClonePreset = dp.id }
    else if (!c.doubaoClonePresets.some((pr) => pr.id === c.activeDoubaoClonePreset)) c.activeDoubaoClonePreset = c.doubaoClonePresets[0].id
  }
  if (p.doubaoClonePresetRename && typeof p.doubaoClonePresetRename === 'string') {
    const dcp = c.doubaoClonePresets.find((pr) => pr.id === c.activeDoubaoClonePreset)
    if (dcp) dcp.name = String(p.doubaoClonePresetRename).slice(0, 60)
  }
  if (p.doubaoClonePresetPatch && typeof p.doubaoClonePresetPatch === 'object') {
    const dcp = c.doubaoClonePresets.find((pr) => pr.id === c.activeDoubaoClonePreset)
    if (dcp) {
      if (typeof p.doubaoClonePresetPatch.speakerId === 'string') dcp.speakerId = p.doubaoClonePresetPatch.speakerId
      if (typeof p.doubaoClonePresetPatch.refAudioPath === 'string') dcp.refAudioPath = p.doubaoClonePresetPatch.refAudioPath
      if (typeof p.doubaoClonePresetPatch.cloneModel === 'string') dcp.cloneModel = p.doubaoClonePresetPatch.cloneModel
      if (typeof p.doubaoClonePresetPatch.appId === 'string') dcp.appId = p.doubaoClonePresetPatch.appId
      if (typeof p.doubaoClonePresetPatch.accessToken === 'string') dcp.accessToken = p.doubaoClonePresetPatch.accessToken
      if (typeof p.doubaoClonePresetPatch.apiVersion === 'string') dcp.apiVersion = p.doubaoClonePresetPatch.apiVersion
      if (typeof p.doubaoClonePresetPatch.apiKey === 'string') dcp.apiKey = p.doubaoClonePresetPatch.apiKey
    }
  }
  if (p.imggenConfig) {
    // reset (full or flag)
    if (p.imggenConfig === 'reset' || p.imggenConfig.reset === true) {
      c.imggenConfig = defaultImggenConfig()
    } else if (p.imggenConfig.field && p.imggenConfig.value !== undefined) {
      const { field, value } = p.imggenConfig
      if (field === 'provider' && PROVIDER_IDS.includes(value)) {
        c.imggenConfig.provider = value
        const meta = PROVIDERS[value]
        if (value === 'bailian') { c.imggenConfig.protocol = 'dashscope-image'; c.imggenConfig.apiPath = '' }
        else if (value === 'comfyui') {
          c.imggenConfig.protocol = 'comfyui-image'; c.imggenConfig.apiPath = ''
          // ComfyUI render can take minutes (queue + render): bump the default
          // timeout to 600000 unless the user already changed it from 300000.
          if (c.imggenConfig.timeoutMs == null || c.imggenConfig.timeoutMs === 300000) c.imggenConfig.timeoutMs = 600000
        }
        else if (meta && meta.fixedUrl) { c.imggenConfig.protocol = 'openai-images'; c.imggenConfig.endpoint = meta.endpoint; c.imggenConfig.apiPath = '' }
      } else if (field === 'protocol' && IMGGEN_PROTOCOLS.includes(value)) c.imggenConfig.protocol = value
      else if (field === 'endpoint') c.imggenConfig.endpoint = String(value || '').trim()
      else if (field === 'apiPath') c.imggenConfig.apiPath = String(value || '').trim()
      else if (field === 'model') c.imggenConfig.model = String(value || '').trim()
      else if (field === 'vae') c.imggenConfig.vae = String(value || '').trim()
      else if (field === 'clip') c.imggenConfig.clip = String(value || '').trim()
      else if (field === 'timeoutMs') c.imggenConfig.timeoutMs = clampTimeout(value, 300000)
      else if (field === 'retryCount') c.imggenConfig.retryCount = Math.max(1, Math.min(Math.floor(Number(value) || 2), 10))
      else if (field === 'responseFormat' && ['auto', 'b64_json', 'url'].includes(value)) c.imggenConfig.responseFormat = value
      else if (field === 'filterImageModels') c.imggenConfig.filterImageModels = value === true
      else if (field === 'apiKey') {
       if (typeof value === 'string' && value.length > 0) c.imggenConfig.apiKey = value
       else if (value === null) c.imggenConfig.apiKey = ''
     }
   }
 }
  // v2.11: add saveImggenPreset op (manual snapshot — replaces old auto-sync mirror)
  if (p.saveImggenPreset === true) {
    const ap = (c.imggenPresets || []).find((pr) => pr.id === c.activeImggenPreset)
    if (ap) ap.config = JSON.parse(JSON.stringify(c.imggenConfig))
  }
  // ---- imggen preset management (v2.1) ----
  if (p.imggenPresetSwitch && typeof p.imggenPresetSwitch === 'string') {
    const target = (c.imggenPresets || []).find((pr) => pr.id === p.imggenPresetSwitch)
    if (target) {
      c.activeImggenPreset = target.id
      // v2.12.3: 「仅显示生图模型」是 UI 状态，读取预设不改变它
      c.imggenConfig = Object.assign({}, target.config, { filterImageModels: c.imggenConfig && c.imggenConfig.filterImageModels !== false })
    }
  }
  if (p.imggenPresetAdd === true) {
    // v2.6: new presets are numbered so multiple unnamed presets are distinguishable
    let max = 0
    for (const pr of (c.imggenPresets || [])) {
      const m = /^新预设(?:\s(\d+))?$/.exec(pr.name || '')
      if (m) max = Math.max(max, m[1] ? Number(m[1]) : 1)
    }
    const np = { id: genPresetId(), name: '新预设 ' + (max + 1), config: defaultImggenConfig() }
    c.imggenPresets = (c.imggenPresets || []).concat([np])
    c.activeImggenPreset = np.id
    c.imggenConfig = Object.assign({}, np.config, { filterImageModels: c.imggenConfig && c.imggenConfig.filterImageModels !== false })
  }
  if (p.imggenPresetDelete && typeof p.imggenPresetDelete === 'string') {
    c.imggenPresets = (c.imggenPresets || []).filter((pr) => pr.id !== p.imggenPresetDelete)
    if (c.imggenPresets.length === 0) {
      // 清空所有预设 → 自动新建 '默认' 预设（所有配置为初始状态）
      const dp = { id: genPresetId(), name: '默认', config: defaultImggenConfig() }
      c.imggenPresets = [dp]
      c.activeImggenPreset = dp.id
      c.imggenConfig = Object.assign({}, dp.config)
    } else {
      if (c.activeImggenPreset === p.imggenPresetDelete || !c.imggenPresets.some((pr) => pr.id === c.activeImggenPreset)) {
        c.activeImggenPreset = c.imggenPresets[0].id
      }
      const active = c.imggenPresets.find((pr) => pr.id === c.activeImggenPreset)
      if (active) c.imggenConfig = Object.assign({}, active.config)
    }
  }
  if (p.imggenPresetRename && typeof p.imggenPresetRename === 'string') {
    const ap = (c.imggenPresets || []).find((pr) => pr.id === c.activeImggenPreset)
    if (ap) ap.name = String(p.imggenPresetRename).slice(0, 60)
  }
  // NOTE: activeComfyWorkflow/comfyWorkflows are TOP-LEVEL, NOT inside imggenConfig.
  // When imggenPresetSwitch overwrites c.imggenConfig above, they are untouched.
  // ---- comfy workflow CRUD (v2.7) ----
  if (p.comfyWfImport && typeof p.comfyWfImport === 'object') {
    // comfyWfImport is pre-parsed by the POST handler (async prepareComfyWorkflow)
    const entry = {
      id: typeof p.comfyWfImport.id === 'string' ? p.comfyWfImport.id : 'wf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
      name: typeof p.comfyWfImport.name === 'string' ? p.comfyWfImport.name : '工作流',
      workflow: typeof p.comfyWfImport.workflow === 'string' ? p.comfyWfImport.workflow : '',
      uiWorkflow: typeof p.comfyWfImport.uiWorkflow === 'string' ? p.comfyWfImport.uiWorkflow : '',
      mapping: p.comfyWfImport.mapping && typeof p.comfyWfImport.mapping === 'object' ? p.comfyWfImport.mapping : null,
      steps: p.comfyWfImport.steps !== undefined ? p.comfyWfImport.steps : '',
      cfg: p.comfyWfImport.cfg !== undefined ? p.comfyWfImport.cfg : '',
      scheduler: p.comfyWfImport.scheduler !== undefined ? p.comfyWfImport.scheduler : '',
      seed: p.comfyWfImport.seed !== undefined ? p.comfyWfImport.seed : ''
    }
    const wasEmpty = (c.comfyWorkflows || []).length === 0
    c.comfyWorkflows = (c.comfyWorkflows || []).concat([entry])
    if (wasEmpty) c.activeComfyWorkflow = entry.id
  }
  if (p.comfyWfDelete && typeof p.comfyWfDelete === 'object' && typeof p.comfyWfDelete.id === 'string') {
    c.comfyWorkflows = (c.comfyWorkflows || []).filter((w) => w.id !== p.comfyWfDelete.id)
    if (c.activeComfyWorkflow === p.comfyWfDelete.id) {
      c.activeComfyWorkflow = c.comfyWorkflows.length > 0 ? c.comfyWorkflows[0].id : ''
    }
  }
  if (p.comfyWfRename && typeof p.comfyWfRename === 'object' && typeof p.comfyWfRename.id === 'string' && typeof p.comfyWfRename.name === 'string') {
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfRename.id)
    if (wf) wf.name = p.comfyWfRename.name
  }
  if (p.comfyWfToggle && typeof p.comfyWfToggle === 'object' && typeof p.comfyWfToggle.id === 'string') {
    c.activeComfyWorkflow = p.comfyWfToggle.id
  }
  if (p.comfyWfUpdateConfig && typeof p.comfyWfUpdateConfig === 'object' && typeof p.comfyWfUpdateConfig.id === 'string') {
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfUpdateConfig.id)
    if (wf) {
      if (p.comfyWfUpdateConfig.steps !== undefined) wf.steps = p.comfyWfUpdateConfig.steps === '' || p.comfyWfUpdateConfig.steps == null ? '' : Number(p.comfyWfUpdateConfig.steps)
      if (p.comfyWfUpdateConfig.cfg !== undefined) wf.cfg = p.comfyWfUpdateConfig.cfg === '' || p.comfyWfUpdateConfig.cfg == null ? '' : Number(p.comfyWfUpdateConfig.cfg)
      if (p.comfyWfUpdateConfig.scheduler !== undefined) wf.scheduler = typeof p.comfyWfUpdateConfig.scheduler === 'string' ? p.comfyWfUpdateConfig.scheduler : ''
      if (p.comfyWfUpdateConfig.seed !== undefined) wf.seed = p.comfyWfUpdateConfig.seed === '' || p.comfyWfUpdateConfig.seed == null ? '' : Number(p.comfyWfUpdateConfig.seed)
    }
  }
  if (p.comfyWfAutoMap && typeof p.comfyWfAutoMap === 'object' && typeof p.comfyWfAutoMap.id === 'string') {
    // comfyWfAutoMap is pre-parsed by the POST handler (async detectComfyMapping)
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfAutoMap.id)
    if (wf && p.comfyWfAutoMap.mapping && typeof p.comfyWfAutoMap.mapping === 'object') {
      wf.mapping = p.comfyWfAutoMap.mapping
    }
  }
  if (p.comfyWfUpdateMapping && typeof p.comfyWfUpdateMapping === 'object' && typeof p.comfyWfUpdateMapping.id === 'string') {
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfUpdateMapping.id)
    if (wf) {
      if (!wf.mapping || typeof wf.mapping !== 'object') wf.mapping = {}
      // v2.9.14: value may be a node-id string OR {node, field} (field override).
      // Back-compat: existing string-only mapping values keep working as-is.
      const v = p.comfyWfUpdateMapping.value
      if (typeof p.comfyWfUpdateMapping.key === 'string') {
        if (typeof v === 'string' && v.trim() !== '') {
          wf.mapping[p.comfyWfUpdateMapping.key] = v
        } else if (typeof v === 'string') {
          // blank node box keeps an empty (unfilled) row so the user can fill it again
          wf.mapping[p.comfyWfUpdateMapping.key] = ''
        } else if (v && typeof v === 'object') {
          wf.mapping[p.comfyWfUpdateMapping.key] = { node: typeof v.node === 'string' ? v.node : '', field: typeof v.field === 'string' ? v.field : '' }
        } else if (v == null) {
          // explicit null/undefined removes the entry (the UI delete button uses comfyWfDeleteMapping)
          delete wf.mapping[p.comfyWfUpdateMapping.key]
        }
      }
    }
  }
  if (p.comfyWfDeleteMapping && typeof p.comfyWfDeleteMapping === 'object' && typeof p.comfyWfDeleteMapping.id === 'string' && typeof p.comfyWfDeleteMapping.key === 'string') {
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfDeleteMapping.id)
    if (wf && wf.mapping && typeof wf.mapping === 'object') {
      delete wf.mapping[p.comfyWfDeleteMapping.key]
    }
  }
  // v2.9.15: custom mappings (unlimited, user-defined injection points)
  if (p.comfyWfCustomMappings && typeof p.comfyWfCustomMappings === 'object' && typeof p.comfyWfCustomMappings.id === 'string') {
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfCustomMappings.id)
    if (wf) {
      wf.customMappings = Array.isArray(p.comfyWfCustomMappings.mappings) ? p.comfyWfCustomMappings.mappings : []
    }
  }
  if (p.comfyWfUpdateJson && typeof p.comfyWfUpdateJson === 'object' && typeof p.comfyWfUpdateJson.id === 'string') {
    // comfyWfUpdateJson is pre-parsed by the POST handler (async prepareComfyWorkflow)
    const wf = (c.comfyWorkflows || []).find((w) => w.id === p.comfyWfUpdateJson.id)
    if (wf && typeof p.comfyWfUpdateJson.workflow === 'string') {
      wf.workflow = p.comfyWfUpdateJson.workflow
      // v2.9.15: update uiWorkflow when user edits the JSON textarea
      if (typeof p.comfyWfUpdateJson.uiWorkflow === 'string') wf.uiWorkflow = p.comfyWfUpdateJson.uiWorkflow
      else wf.uiWorkflow = ''
    }
  }
  if (p.fallbackConfig) {
    if (p.fallbackConfig === 'reset' || p.fallbackConfig.reset === true) {
      c.fallbackConfig = defaultFallbackConfig()
    } else if (p.fallbackConfig.field && p.fallbackConfig.value !== undefined) {
      const { field, value } = p.fallbackConfig
      if (field === 'provider' && Object.keys(FALLBACK_PROVIDERS).includes(value)) {
        c.fallbackConfig.provider = value
        var curModels = c.fallbackConfig.models || []
        var isOvhDefaults = curModels.length > 0 && curModels.every(function (m) { return OVHCLOUD_DEFAULT_MODELS.indexOf(m) >= 0 })
        if (curModels.length === 0 || isOvhDefaults) {
          c.fallbackConfig.models = [...OVHCLOUD_DEFAULT_MODELS]
        }
      } else if (field === 'timeoutMs') c.fallbackConfig.timeoutMs = clampTimeout(value, 120000)
      else if (field === 'enabled') c.fallbackConfig.enabled = value !== false
      else if (field === 'resetModels') { c.fallbackConfig.models = [...OVHCLOUD_DEFAULT_MODELS] }
      else if (field === 'addModel' && typeof value === 'string' && value.length > 0) {
        if (!c.fallbackConfig.models.includes(value)) c.fallbackConfig.models.push(value)
      } else if (field === 'removeModel' && typeof value === 'string') {
        c.fallbackConfig.models = c.fallbackConfig.models.filter(m => m !== value)
      } else if (field === 'reorder' && value && typeof value === 'object' && Number.isInteger(value.from) && Number.isInteger(value.to)) {
        var arr = c.fallbackConfig.models.slice()
        var from = Math.max(0, Math.min(arr.length - 1, value.from))
        var to = Math.max(0, Math.min(arr.length - 1, value.to))
        if (from !== to) { var moved = arr.splice(from, 1)[0]; arr.splice(to, 0, moved); c.fallbackConfig.models = arr }
      }
    }
  }
  if (p.globalConfig) {
    if (p.globalConfig === 'reset' || p.globalConfig.reset === true) {
      c.globalConfig = defaultGlobalConfig()
    } else if (p.globalConfig.field && p.globalConfig.value !== undefined) {
      const { field, value } = p.globalConfig
      if (field === 'backoffBase') c.globalConfig.backoffBase = Math.max(100, Math.floor(Number(value) || 800))
      else if (field === 'backoffMax') c.globalConfig.backoffMax = Math.max(500, Math.floor(Number(value) || 5000))
      else if (field === 'backoff429Base') c.globalConfig.backoff429Base = Math.max(100, Math.floor(Number(value) || 2000))
      else if (field === 'backoff429Max') c.globalConfig.backoff429Max = Math.max(500, Math.floor(Number(value) || 10000))
      else if (field === 'retryStatusCodes') c.globalConfig.retryStatusCodes = String(value || '402,408,429,500,502,503,504,NET')
      else if (field === 'verifyReminder') c.globalConfig.verifyReminder = value === true
      else if (field === 'dynamicMultimodalAdapt') c.globalConfig.dynamicMultimodalAdapt = value === true
      else if (field === 'nativeVisionGate') c.globalConfig.nativeVisionGate = value === true
      else if (field === 'analyzeImageMaxCount') c.globalConfig.analyzeImageMaxCount = clampAnalyzeImageMaxCount(value)
      else if (field === 'visionReview') c.globalConfig.visionReview = value === true
      else if (field === 'showImageMaxHeight') c.globalConfig.showImageMaxHeight = clampMaxHeight(value, 420)
      else if (field === 'showVideoMaxHeight') c.globalConfig.showVideoMaxHeight = clampMaxHeight(value, 360)
      else if (field === 'prompt' && value && typeof value === 'object' && PROMPT_KEYS.includes(value.key)) {
        // v2.17: per-module prompt override. Empty text clears the override so
        // the built-in default applies again (the panel's "reset" button).
        c.globalConfig.prompts = c.globalConfig.prompts && typeof c.globalConfig.prompts === 'object' ? { ...c.globalConfig.prompts } : {}
        const text = typeof value.text === 'string' ? value.text.trim().slice(0, PROMPT_MAX_CHARS) : ''
        if (text.length > 0) c.globalConfig.prompts[value.key] = text
        else delete c.globalConfig.prompts[value.key]
      }
    }
  }
  if (p.mirrorConfig) {
    if (p.mirrorConfig === 'reset' || p.mirrorConfig.reset === true) {
      c.mirrorConfig = defaultMirrorConfig()
    } else if (p.mirrorConfig.field && p.mirrorConfig.value !== undefined) {
      const { field, value } = p.mirrorConfig
      const mc = c.mirrorConfig
      if (field === 'autoVisionEnabled') mc.autoVisionEnabled = value === true
      else if (field === 'mirrorAllEnabled') mc.mirrorAllEnabled = value === true
      else if (field === 'addMapping' && value && typeof value === 'object') {
        mc.mappings = (mc.mappings || []).concat([{
          id: typeof value.id === 'string' && value.id.length > 0 ? value.id : genId(),
          originalProvider: typeof value.originalProvider === 'string' ? value.originalProvider : '',
          originalModel: typeof value.originalModel === 'string' ? value.originalModel : '',
          mirrorName: typeof value.mirrorName === 'string' ? value.mirrorName.trim() : ''
        }])
      } else if (field === 'removeMapping' && typeof value === 'string') {
        mc.mappings = (mc.mappings || []).filter((m) => m.id !== value)
      } else if (field === 'updateMapping' && value && typeof value === 'object' && typeof value.id === 'string') {
        mc.mappings = (mc.mappings || []).map((m) => {
          if (m.id !== value.id) return m
          const next = { ...m }
          if (typeof value.originalProvider === 'string') next.originalProvider = value.originalProvider
          if (typeof value.originalModel === 'string' && value.originalModel.length > 0) next.originalModel = value.originalModel
          if (typeof value.mirrorName === 'string') next.mirrorName = value.mirrorName.trim()
          return next
        })
      } else if (field === 'reorder' && value && typeof value === 'object' && Number.isInteger(value.from) && Number.isInteger(value.to)) {
        var mArr = (mc.mappings || []).slice()
        var mFrom = Math.max(0, Math.min(mArr.length - 1, value.from))
        var mTo = Math.max(0, Math.min(mArr.length - 1, value.to))
        if (mFrom !== mTo) { var mMoved = mArr.splice(mFrom, 1)[0]; mArr.splice(mTo, 0, mMoved); mc.mappings = mArr }
      }
    } else if (Array.isArray(p.mirrorConfig.mappings)) {
      // Full mirrorConfig replacement
      c.mirrorConfig = normalizeMirrorConfig(p.mirrorConfig)
    }
  }
  // 全量 apis 替换（供拖拽重排等）
  if (Array.isArray(p.apis)) {
    c.apis = p.apis.map((a) => {
      if (!a || typeof a !== 'object') return newCard()
      const target = c.apis.find((x) => x.id === a.id) || newCard()
      const patch = Object.assign({}, target, {
        id: target.id,
        name: typeof a.name === 'string' && a.name.length > 0 ? a.name.slice(0, 60) : target.name,
        provider: PROVIDER_IDS.includes(a.provider) ? a.provider : target.provider,
        protocol: PROTOCOLS.includes(a.protocol) ? a.protocol : target.protocol,
        endpoint: typeof a.endpoint === 'string' ? a.endpoint : target.endpoint,
        model: typeof a.model === 'string' ? a.model : target.model,
        collapsed: a.collapsed === true,
        video: a.video === true,
        audio: a.audio === true,
        contextWindow: typeof a.contextWindow === 'number' ? a.contextWindow : target.contextWindow,
        maxOutput: typeof a.maxOutput === 'number' ? a.maxOutput : target.maxOutput
      })
      // timeoutMs：补丁里有合法数值才覆盖，否则保留 target 现值
      if (a.timeoutMs !== undefined && a.timeoutMs !== null && a.timeoutMs !== '') {
        patch.timeoutMs = clampTimeout(a.timeoutMs)
      }
      // apiKey：显式传入字符串则覆盖；传入 null 则清空；未传（masked 结构）保留 target 现值
      if (a.apiKey !== undefined) {
        if (typeof a.apiKey === 'string' && a.apiKey.length > 0) patch.apiKey = a.apiKey
        else if (a.apiKey === null) patch.apiKey = ''
      }
      return patch
    })
  }
  // 单卡片单字段补丁
  if (p.patchCard && p.patchCard.id) {
    const target = c.apis.find((x) => x.id === p.patchCard.id)
    if (target) {
      const { field, value } = p.patchCard
      if (field === 'name') target.name = String(value || '').slice(0, 60)
      else if (field === 'endpoint') target.endpoint = String(value || '').trim()
      else if (field === 'model') target.model = String(value || '').trim()
      else if (field === 'timeoutMs') {
        if (value !== undefined && value !== null && String(value).trim() !== '') target.timeoutMs = clampTimeout(value)
      } else if (field === 'apiKey') {
        if (typeof value === 'string' && value.length > 0) target.apiKey = value
        else if (value === null) target.apiKey = ''
      } else if (field === 'provider' && PROVIDER_IDS.includes(value)) target.provider = value
      else if (field === 'protocol' && PROTOCOLS.includes(value)) target.protocol = value
      else if (field === 'collapsed') target.collapsed = value === true
      else if (field === 'enabled') target.enabled = value === true
      else if (field === 'video') target.video = value === true
      else if (field === 'audio') target.audio = value === true
      else if (field === 'contextWindow') { if (value !== undefined && value !== null && String(value).trim() !== '') target.contextWindow = Math.max(1, Math.floor(Number(value) || 262144)) }
      else if (field === 'maxOutput') { if (value !== undefined && value !== null && String(value).trim() !== '') target.maxOutput = Math.max(1, Math.floor(Number(value) || 32768)) }
    }
  }
  // 新增卡片
  if (p.addCard) {
    const at = Number.isInteger(p.addCard.at) ? Math.max(0, Math.min(c.apis.length, p.addCard.at)) : c.apis.length
    c.apis.splice(at, 0, newCard())
  }
  // 删除卡片
  if (p.deleteCard && p.deleteCard.id) {
    c.apis = c.apis.filter((x) => x.id !== p.deleteCard.id)
  }
  // 重排
  if (p.reorderCard && p.reorderCard.id && Number.isInteger(p.reorderCard.to)) {
    const from = c.apis.findIndex((x) => x.id === p.reorderCard.id)
    const to = Math.max(0, Math.min(c.apis.length - 1, p.reorderCard.to))
    if (from >= 0 && from !== to) {
      const [moved] = c.apis.splice(from, 1)
      c.apis.splice(to, 0, moved)
    }
  }
  // 置顶 / 沉底
  if (p.moveCardTo && p.moveCardTo.id) {
    const from = c.apis.findIndex((x) => x.id === p.moveCardTo.id)
    if (from >= 0) {
      const [moved] = c.apis.splice(from, 1)
      if (p.moveCardTo.position === 'top') c.apis.unshift(moved)
      else c.apis.push(moved)
    }
  }
  return normalizeConfig(c)
}

// ---------- update check (About panel) ----------
function parseVersionParts(v) {
  return String(v || '').trim().replace(/^v/i, '').split(/[.+\-]/).map((p) => parseInt(p, 10) || 0)
}

function compareVersions(a, b) {
  const pa = parseVersionParts(a)
  const pb = parseVersionParts(b)
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

// Windows corporate SSL inspection often breaks Node fetch (UNABLE_TO_VERIFY_LEAF_SIGNATURE).
// Fall back to system-cert PowerShell when native fetch cannot reach GitHub.
function fetchJsonViaPowerShell(url, headers) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, status: 'NO_PS', body: null, message: 'powershell fallback unavailable' })
      return
    }
    const headerPairs = Object.entries(headers || {}).map(([k, v]) => `'${String(k)}'='${String(v).replace(/'/g, "''")}'`).join('; ')
    const headerExpr = headerPairs ? `@{ ${headerPairs} }` : 'null'
    const script = `
      $ErrorActionPreference = 'Stop'
      try {
        $h = ${headerExpr}
        if ($h) { $r = Invoke-RestMethod -Uri '${url.replace(/'/g, "''")}' -Headers $h -TimeoutSec 12 }
        else { $r = Invoke-RestMethod -Uri '${url.replace(/'/g, "''")}' -TimeoutSec 12 }
        $r | ConvertTo-Json -Depth 8 -Compress
      } catch { Write-Output '__ERR__' + $_.Exception.Message }
    `
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim()
      if (err) {
        resolve({ ok: false, status: 'NET', body: null, message: String(err.message || stderr || text).slice(0, 500) })
        return
      }
      if (text.startsWith('__ERR__')) {
        resolve({ ok: false, status: 'NET', body: null, message: text.slice(7).slice(0, 500) })
        return
      }
      try {
        resolve({ ok: true, status: 200, body: JSON.parse(text), message: '' })
      } catch (e) {
        resolve({ ok: false, status: 'PARSE', body: null, message: String(e && e.message || e) })
      }
    })
  })
}

async function githubJson(url, headers) {
  const native = await httpJson(url, 'GET', headers, undefined, 12000)
  if (native && native.ok) return native
  const msg = String((native && native.message) || '')
  const certish = /unable to verify|certificate|TLS|SSL|fetch failed|UNABLE_TO_VERIFY/i.test(msg) || native?.status === 'NET'
  if (!certish) return native
  return fetchJsonViaPowerShell(url, headers)
}

async function fetchRemoteVersion() {
  const ghHeaders = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  try {
    const r = await githubJson(GITHUB_API_REPO + '/releases/latest', ghHeaders)
    if (r.ok && r.body && typeof r.body.tag_name === 'string') {
      return {
        version: r.body.tag_name,
        source: 'release',
        name: r.body.name || r.body.tag_name,
        url: r.body.html_url || GITHUB_REPO_URL,
        publishedAt: r.body.published_at || null
      }
    }
  } catch { /* fall through */ }
  try {
    const r = await githubJson(GITHUB_API_REPO + '/tags?per_page=1', ghHeaders)
    // PowerShell Invoke-RestMethod may unwrap a 1-element array into a single object.
    const tags = Array.isArray(r.body) ? r.body : (r.body && typeof r.body.name === 'string' ? [r.body] : [])
    if (r.ok && tags[0] && typeof tags[0].name === 'string') {
      const tag = tags[0].name
      return {
        version: tag,
        source: 'tag',
        name: tag,
        url: GITHUB_REPO_URL + '/releases/tag/' + encodeURIComponent(tag),
        publishedAt: null
      }
    }
  } catch { /* fall through */ }
  // GitHub repo root is the plugin package itself (not the local monorepo layout).
  for (const branch of ['main', 'master']) {
    try {
      const r = await githubJson('https://raw.githubusercontent.com/huashenglian/dsh-omni-workstation/' + branch + '/package.json', { Accept: 'application/json' })
      if (r.ok && r.body && typeof r.body.version === 'string') {
        return { version: r.body.version, source: 'package', name: r.body.version, url: GITHUB_REPO_URL, publishedAt: null }
      }
    } catch { /* try next branch */ }
  }
  return null
}

// ---------- web settings routes (browser <-> host over HTTP) ----------
const readBody = (req) => new Promise((resolve) => {
  let data = ''
  req.on('data', (chunk) => { data += chunk })
  req.on('end', () => resolve(data || null))
  req.on('error', () => resolve(null))
})
const jsonOut = (res, status, obj) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(JSON.stringify(obj))
}

/**
 * Register/unregister the `/build-video-tool` slash command based on
 * videoBuilderEnabled. Command discovery is UI-only (0 token); the guide is
 * steered into the agent only when the user invokes the command.
 */
async function syncBuilderCommand(ctx) {
  if (!ctx) return
  let commands = null
  try { commands = ctx.get('commands') } catch { commands = null }
  if (!commands || typeof commands.register !== 'function') return
  const cfg = await loadConfig(ctx)
  const should = cfg.videoBuilderEnabled !== false
  if (should && !builderCmdRegistered) {
    builderCmdDisposer = commands.register({
      name: VIDEO_BUILDER_CMD,
      description: '构建自定义视频工具与前端卡片（适配内置供应商未覆盖的平台）',
      input: { hint: '[平台文档/URL/Key/模型等要求]' },
      handler: async ({ agent, rawInput }) => {
        const live = await loadConfig(ctx)
        const cards = Array.isArray(live.videoCards) ? live.videoCards : []
        const limit = clampVideoCardLimit(live.videoCardLimit)
        if (cards.length >= limit) {
          return {
            kind: 'error',
            text: '视频卡片已达上限（' + cards.length + '/' + limit + '），无法构建新的自定义视频工具。请先在设置 → 模型 → 视频中删除不需要的卡片后再试。'
          }
        }
        const userPrompt = String(rawInput || '').trim()
        const guide = buildVideoBuilderGuide(userPrompt, live, limit)
        try {
          agent.steer(createUserMessage({
            content: [{
              type: 'text',
              text: guide
            }],
            source: { kind: 'user' }
          }))
        } catch (e) {
          return { kind: 'error', text: '注入构建指南失败：' + String(e && e.message || e) }
        }
        return {
          kind: 'success',
          text: '已注入自定义视频工具构建指南（当前卡片 ' + cards.length + '/' + limit + '）。请按对话中的指南完成构建。'
        }
      }
    })
    builderCmdRegistered = true
  } else if (!should && builderCmdRegistered) {
    if (builderCmdDisposer) { try { builderCmdDisposer() } catch { /* best-effort */ } builderCmdDisposer = null }
    builderCmdRegistered = false
  }
}

// ---------- v2.14: file-driven configuration (boot report + hot reload) ----------
// In CLI/headless compositions the JSON file is the ONLY configuration surface
// (no settings page, no /omni routes), so the host half must say what it
// resolved and what is live. loadConfig() already re-reads the values on every
// call; what needs a reconcile is tool/twin/command REGISTRATION, which happened
// only on a web POST before this version.

/** Cheap change detector for the active config file (path + mtime + size). */
function configStamp() {
  const file = configFile()
  try {
    const st = statSync(file)
    return file + '|' + st.mtimeMs + '|' + st.size
  } catch {
    return file + '|missing'
  }
}

/** Stamp of the last write we performed ourselves (suppresses reload noise). */
let selfWriteStamp = ''
/** Stamp last reconciled with the tool registry. */
let configStampSeen = ''
let configResyncInFlight = false

/**
 * Reconcile tool/twin/command registration with the on-disk config when it
 * changed. Called from `agent/pre-step`, i.e. at most once per step, and it
 * short-circuits on an unchanged stamp. No file watcher: nothing to leak.
 */
async function maybeResyncFromDisk(why) {
  if (!appCtx || configResyncInFlight) return
  const stamp = configStamp()
  if (stamp === configStampSeen) return
  configResyncInFlight = true
  configStampSeen = stamp
  const external = stamp !== selfWriteStamp
  try {
    const cfg = await loadConfig(appCtx)
    await syncToolRegistration()
    try { await syncBuilderCommand(appCtx) } catch { /* best-effort */ }
    omniLog(external ? 'info' : 'debug', 'config reloaded from disk (' + why + '): ' + configFile() + ' | ' + configSummary(cfg).text)
  } catch (e) {
    omniLog('warn', 'config reload failed: ' + errText(e))
  } finally {
    configResyncInFlight = false
  }
}

/**
 * One-line, human-readable state of every module gate — the same predicates the
 * tool registration uses, so the log cannot claim a module that is not live.
 * @returns {{ text: string, active: number }}
 */
function configSummary(cfg) {
  const cards = validCards(cfg)
  const vlm = isVlmLive(cfg)
  const toolkitNames = toolkitToolNames(cfg)
  const imggen = isImggenLive(cfg)
  const vids = videoLiveCards(cfg)
  const video = isVideoLive(cfg)
  const tts = isVoiceLive(cfg)
  const stt = isSttLive(cfg)
  const media = isMediaLive(cfg)
  const parts = [
    'vlm=' + (vlm ? 'on(' + (cards.length > 0 ? cards.length + ' card' + (cards.length === 1 ? '' : 's') : 'fallback') + ')' : 'off'),
    'toolkit=' + (toolkitNames.length > 0 ? 'on(' + toolkitNames.length + '/' + VISION_TOOL_NAMES.length + ')' : 'off'),
    'media=' + (media ? 'on' : 'off'),
    'imggen=' + (imggen ? 'on' : 'off'),
    'video=' + (video ? 'on(' + vids.length + ')' : 'off'),
    'tts=' + (tts ? 'on' : 'off'),
    'stt=' + (stt ? 'on' : 'off'),
    'fallback=' + (fallbackHasModels(cfg) ? 'on' : 'off')
  ]
  return { text: parts.join(' '), active: parts.filter((p) => !p.endsWith('=off')).length }
}

/**
 * Boot report: resolved path, the location kind, which modules are live, and —
 * when nothing is — exactly what the file is missing. Fire-and-forget.
 */
function reportBootConfig(ctx) {
  void (async () => {
    try {
      const info = activeConfigPaths()
      ensureSchemaBeside(info.file)
      const cfg = await loadConfig(ctx)
      const summary = configSummary(cfg)
      omniLog('info', 'config: ' + info.file + ' (' + info.source + ') | ' + summary.text)
      // `webServer` may be provided AFTER this plugin applies (it is no longer an
      // inject dependency), so the "no settings page here" hint is decided on a
      // short unref'd timer instead of at boot — otherwise every web boot would
      // be mislabelled as headless.
      const hintTimer = setTimeout(() => {
        try {
          if (!hasWebServer()) {
            omniLog('info', 'CLI/headless 面：无设置页与 /omni 路由，直接编辑 ' + info.file + ' 即可（存盘自动生效）')
          }
        } catch { /* best-effort */ }
      }, 2500)
      if (hintTimer && typeof hintTimer.unref === 'function') hintTimer.unref()
      if (info.source === 'plugin') {
        omniLog('warn', '配置仍在插件安装目录（旧位置）: ' + info.file + ' — 升级/重装会丢失；复制到 ' + info.homeFile + ' 即切换（优先）')
      }
      if (info.source === 'home' && info.pluginFile && info.pluginFile !== info.homeFile && existsSync(info.pluginFile)) {
        omniLog('warn', 'home 配置优先，已忽略插件目录内的旧配置: ' + info.pluginFile)
      }
      if (summary.active === 0) {
        omniLog('warn', '没有任何模块生效：apis 中的卡片需要 endpoint + model + apiKey（文件: ' + info.file + '）')
      }
    } catch (e) {
      omniLog('warn', 'config boot report failed: ' + errText(e))
    }
  })()
}

function apply(ctx) {
  appCtx = ctx

  // 首次启动：按当前配置决定工具是否可见
  syncToolRegistration()
  // v2.14: say where the config came from and which modules are live (the only
  // feedback a CLI/headless user gets), then remember the stamp so the next
  // agent step does not re-sync what boot already synced.
  reportBootConfig(ctx)
  configStampSeen = configStamp()
  // v2.11.1: slash-command builder. `commands` may be absent in headless
  // compositions — probe first, fall back to optional inject.
  void (async () => {
    try {
      const c = ctx.get('commands')
      if (c) { await syncBuilderCommand(ctx); return }
    } catch { /* not yet available */ }
    try {
      ctx.inject(['commands'], () => { void syncBuilderCommand(ctx) })
    } catch (e) {
      ctx.logger?.warn?.('omni-workstation: commands inject failed: %s', String(e && e.message || e))
    }
  })()

  // 供应商适配器注册/卸载（如用户配置的供应商在设置文档加载后上线）时，
  // 重新对账 twin 路由。幂等：自身注册触发的重入会被 `-omni-workstation` 后缀排除。
  ctx.on('llm/adapters-updated', () => {
    void (async () => {
      const cfg = await loadConfig(ctx)
      const should = isVlmLive(cfg)
      await syncTwins(ctx, cfg, should)
    })().catch((e) => ctx.logger?.warn('omni-workstation: adapters-updated sync failed: %s', e && e.message ? e.message : String(e)))
  })

  // v2.13 STT-first conflict (L1): deny analyze_media audio calls BEFORE
  // dispatch (no wasted VLM call) while the transcribe tool is registered.
  // Direct subscription (not ctx.inject): `tools` is a hard inject dependency
  // of this plugin, so an inject branch would never fire — same precedent as
  // the llm/adapters-updated listener above. Video calls and all other tools
  // pass straight through; a guard failure must never break dispatch.
  const onSttPreExecute = async (exec, next) => {
    try {
      if (sttVisible && exec && exec.name === 'analyze_media') {
        const agent = exec.agent
        const events = agent && agent.session && Array.isArray(agent.session.events) ? agent.session.events : undefined
        const reason = sttAudioDenyReason(true, exec.name, exec.arguments, events)
        if (reason) return { kind: 'deny', reason }
      }
      // v2.13.2 / v2.17: "native vision first" gate — only when the user turned
      // it on (and dynamic adaptation is on) and the source model declares image
      // input is analyze_image denied unless native_vision_failed:true.
      const nvReason = nativeVisionDenyReason(lastNativeVisionGate, lastDynamicAdapt, lastSourceAcceptsImages, exec && exec.name, exec && exec.arguments)
      if (nvReason) return { kind: 'deny', reason: nvReason }
    } catch { /* never break dispatch */ }
    return next()
  }
  ctx.on('tools/pre-execute', onSttPreExecute)

  // v2.19 removed the blanket `read_image` hint: it fired on ANY failure (a .ts
  // path, a corrupt file, …) and translated a one-off path mistake into "I have
  // no vision". v2.19.1 restores a deliberately NARROW branch: only the
  // IMAGE_UNSUPPORTED_MODEL code — the route itself cannot read images — gets a
  // strong "use analyze_image" instruction. Every other failure stays verbatim,
  // so the model corrects its own path/format mistake from the native error.
  const onReadImagePostExecute = async (exec, result, next) => {
    try {
      if (exec && exec.name === 'read_image' && result && result.isError === true) {
        const code = result.error && result.error.info && result.error.info.code
        if (code === 'IMAGE_UNSUPPORTED_MODEL') {
          const cfg = await loadConfig(ctx)
          if (isVlmLive(cfg)) {
            const hint = '【必须改用图片分析工具】当前模型没有视觉能力，看不到图片；继续用 read_image 会被拒绝，部分上游还会让本次请求直接中断。需要看图时立刻调用 analyze_image（传 image_path 或 attachment_id，并给出具体问题）。'
            const content = Array.isArray(result.content) ? result.content : []
            return { kind: 'accept', content: [...content, { type: 'text', text: hint }] }
          }
        }
      }
    } catch { /* fall through to the untouched result */ }
    return next()
  }
  ctx.on('tools/post-execute', onReadImagePostExecute)

  // v1.8: track the last source provider/model the agent used so twin
  // routes wrap only that one provider. `agent/request` is a cordis
  // waterfall: each listener gets (payload, next); it MUST call next() and
  // RETURN the config (the waterfall's return value is the outermost
  // listener's return — returning undefined breaks the agent). The twin
  // reconcile runs fire-and-forget in the background; the request is never
  // blocked or modified. Filter out twin routes (auto-vision / *-omni-workstation /
  // *-vision) so the twin's own requests don't overwrite lastSource (that
  // would freeze it to the twin route and recurse).
  ctx.on('agent/request', async (payload, next) => {
    const config = await next()
    if (!config || typeof config.provider !== 'string') return config
    const provider = config.provider
    if (provider === 'auto-vision' || provider.endsWith('-omni-workstation') || provider.endsWith('-vision') || provider.startsWith('omni-workstation-m-')) return config
    const model = typeof config.model === 'string' ? config.model : null
    if (provider === lastSourceProvider && model === lastSourceModel) return config
    lastSourceProvider = provider
    lastSourceModel = model
    void (async () => {
      try {
        lastSourceAcceptsImages = await sourceModelAcceptsImages(ctx)
      } catch { lastSourceAcceptsImages = false }
      try {
        const cfg = await loadConfig(ctx)
        lastDynamicAdapt = !cfg.globalConfig || cfg.globalConfig.dynamicMultimodalAdapt !== false
        lastNativeVisionGate = nativeVisionGateArmed(cfg)
        const should = isVlmLive(cfg)
        await syncTwins(ctx, cfg, should)
      } catch (e) {
        ctx.logger?.warn('omni-workstation: agent/request sync failed: %s', e && e.message ? e.message : String(e))
      }
    })()
    return config
  })

  // v2.0: token optimization — keep tool-result image blocks (e.g. show_image
  // output) out of the model surface. agent/request cannot do this (the
  // messages are built after the waterfall), so sanitize at agent/pre-step:
  // (1) shadow historical tool/result events on the session surface so
  //     deriveMessages() — including compaction — yields text markers, and
  // (2) sanitize tool-result images in this step's claimed messages. User
  //     message images are preserved. `agent/pre-step` is a cordis waterfall:
  //     the listener MUST await next() and return the decision.
  // v2.11.2/2.11.3: when dynamicMultimodalAdapt is on AND the current source
  // model declares image input, SKIP sanitization so the model can see
  // tool-result images natively (prefer native vision / read_image). Adapt
  // off, or text-only models → keep the analyze_image sanitize path.
  ctx.on('agent/pre-step', async (payload, next) => {
    // v2.14: a hand-edited config (the only surface in CLI/headless) is picked
    // up without a restart — stamp comparison, no watcher, at most once a step.
    void maybeResyncFromDisk('agent step')
    const decision = await next()
    if (!decision || decision.kind === 'reject') return decision
    // v2.12: remember the live workspace root so /omni/media can bound reads.
    // v0.1.1: per session — `session.id` first, then `agent.id`; when neither
    // exists the write is still recorded (on '__default__') so it is never lost.
    if (payload && payload.agent) {
      const agent = payload.agent
      const session = agent.session
      const sid = String((session && session.id) || agent.id || '') || '__default__'
      if (sid === '__default__') {
        ctx.logger?.warn?.('omni-workstation: agent/pre-step has no session.id/agent.id — media root recorded under %s', sid)
      }
      try { const c = sessionCwd({ agent }); if (c) _setMediaRootCwd(sid, c) } catch { /* ignore */ }
    }
    try {
      const cfg = await loadConfig(ctx)
      lastDynamicAdapt = !cfg.globalConfig || cfg.globalConfig.dynamicMultimodalAdapt !== false
      lastNativeVisionGate = nativeVisionGateArmed(cfg)
      if (lastDynamicAdapt) {
        const accepts = await sourceModelAcceptsImages(ctx)
        lastSourceAcceptsImages = accepts
        if (accepts) return decision
      } else {
        lastSourceAcceptsImages = false
      }
    } catch { /* fall through to sanitize */ }
    const session = payload && payload.agent && payload.agent.session
    if (session) {
      // Layer 1: shadow historical tool/result events on the session surface so
      // deriveMessages() — including compaction — yields markers instead of images.
      try {
        await sanitizeSessionToolResults(session, ctx.logger)
      } catch (e) {
        ctx.logger?.warn?.('omni-workstation: session-surface sanitization failed (%s)', String(e && e.message || e))
      }
    }
    // Layer 2: sanitize tool-result messages in the claimed messages (works
    // regardless of session availability).
    const messages = Array.isArray(decision.messages) ? decision.messages : (Array.isArray(payload.messages) ? payload.messages : [])
    let anyChanged = false
    const rewritten = messages.map((message) => {
      if (!message || !Array.isArray(message.content)) return message
      const isTool = message.role === 'tool'
        || message.content.some((b) => b && (b.type === 'tool-result' || b.type === 'toolResult' || b.type === 'tool'))
      if (!isTool) return message
      const result = rewriteImagesDeep(message.content, toolImageMarker)
      if (result.changed) anyChanged = true
      return result.changed ? { ...message, content: result.content } : message
    })
    if (anyChanged) return { ...decision, messages: rewritten }
    return decision
  })

  // v2.14: bind the HTTP surface only where a webServer exists (web/desktop
  // compositions). CLI/headless compositions get the tools, no routes.
  bindWebRoutes(ctx)
  // `webServer` is no longer an injected dependency, so a composition may
  // provide it after this plugin applied. Bind as soon as it shows up; the
  // per-context guard in bindWebRoutes makes the second call a no-op.
  if (!boundRouteContexts.has(ctx)) {
    try { ctx.inject(['webServer'], () => bindWebRoutes(ctx)) } catch { /* CLI face: no webServer service at all */ }
  }

  // v2.17: one system-prompt section carries the (editable) per-module usage
  // instructions. The text is a provider so a panel save applies to the next
  // assembly without a restart; switched-off modules contribute nothing.
  if (!boundPromptContexts.has(ctx)) {
    try {
      ctx.inject(['systemPrompt'], (promptCtx) => {
        boundPromptContexts.add(ctx)
        promptCtx.effect(() => promptCtx.systemPrompt.section({
          name: 'omni:workstation',
          order: 2950,
          text: () => {
            try { return buildPromptText(liveCfg) } catch { return '' }
          }
        }))
      })
    } catch { /* compositions without a system prompt registry */ }
  }

  // v2.19: per-turn native-vision capability statement. A section text provider
  // is synchronous, so the capability check (an async resolveModelInfo) runs in
  // the assemble waterfall, which carries the step's modelSelection. This is
  // the ONLY place that claims "you can see" — and only when the model itself
  // declares image input. A text-only route is told the opposite, never this.
  if (!boundVisionPromptContexts.has(ctx)) {
    try {
      ctx.inject(['systemPrompt', 'llm'], (promptCtx) => {
        boundVisionPromptContexts.add(ctx)
        promptCtx.effect(() => promptCtx.on('system-prompt/assemble', async (assembly, context, next) => {
          const out = await next()
          try {
            const sel = context && context.modelSelection
            if (!sel || typeof sel.provider !== 'string' || typeof sel.model !== 'string') return out
            const cfg = await loadConfig(ctx)
            if (!isVlmLive(cfg)) return out
            const gc = cfg.globalConfig || defaultGlobalConfig()
            let accepts = null
            try {
              const info = await ctx.llm.resolveModelInfo(sel.provider, sel.model, context.signal)
              accepts = Array.isArray(info && info.inputModalities) ? info.inputModalities.includes('image') : false
            } catch { accepts = null }
            const text = buildVisionCapabilityText({
              accepts,
              adaptive: gc.dynamicMultimodalAdapt !== false,
              gate: nativeVisionGateArmed(cfg)
            })
            if (!text) return out
            const sections = Array.isArray(out && out.sections) ? out.sections.slice() : []
            const at = sections.findIndex((s) => s && s.name === 'omni:workstation')
            // v2.21 / 0.2.2-beta.5: dsh 0.3.0 的 system-prompt 会读取每个 section 的
            // `order` 并写入 system/message 事件；缺失会变成 undefined，被新的
            // JSON 快照校验拒收，导致整轮对话失败（消息被吞）。紧跟主 section 的 2950。
            sections.splice(at >= 0 ? at + 1 : sections.length, 0, { name: 'omni:workstation:vision', order: 2951, text })
            return { ...out, sections }
          } catch { return out }
        }))
      })
    } catch { /* compositions without a system prompt registry */ }
  }
}
const boundPromptContexts = new WeakSet()
const boundVisionPromptContexts = new WeakSet()

// ---------------------------------------------------------------------------
// /omni/* HTTP surface (web compositions only)
//
// `webServer.register()` throws on a duplicate path, so the routes are bound at
// most once per fiber and every disposer is handed to `ctx.effect`, making a
// plugin reload tear the surface down cleanly instead of throwing on the second
// binding. The handler bodies below keep the indentation they had inside
// apply(); `bind()` is the registration channel.
// ---------------------------------------------------------------------------
// One binding per plugin context (a reload disposes the fiber, which clears the
// entry and lets the fresh apply() re-bind).
const boundRouteContexts = new WeakSet()

function bindWebRoutes(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') return
  if (boundRouteContexts.has(ctx)) return
  boundRouteContexts.add(ctx)
  const disposers = []
  const bind = (route) => { disposers.push(webServer.register(route)) }
  try {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* best-effort */ }
      }
      boundRouteContexts.delete(ctx)
    })
  } catch { /* no fiber (bare test context) — routes simply stay bound */ }

  bind({
    kind: 'exact',
    path: '/omni/config',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        const cfg = await loadConfig(ctx)
        jsonOut(res, 200, {
          ok: true,
          version: pkgVersion,
          config: masked(cfg),
          path: await configFile(ctx),
          visible: isVlmLive(cfg),
          twinVisible: isVlmLive(cfg),
          imggenVisible: isImggenLive(cfg),
          videoVisible: isVideoLive(cfg),
          videoTools: (Array.isArray(cfg.videoCards) ? cfg.videoCards : []).map(c => ({ id: c.id, name: c.name, type: c.type, toolName: c.toolName, source: c.source === 'ai' ? 'ai' : 'user', visible: isVideoLive(cfg) && c.enabled !== false && isVideoConfigValid(c.config) })),
          videoCardLimit: clampVideoCardLimit(cfg.videoCardLimit),
          videoBuilderEnabled: cfg.videoBuilderEnabled !== false,
          voiceVisible: isVoiceLive(cfg),
          ttsVisible: isVoiceLive(cfg),
          sttVisible: isSttLive(cfg),
          fallbackConfig: masked(cfg).fallbackConfig,
          fallbackVisible: fallbackHasModels(cfg),
          globalConfig: masked(cfg).globalConfig,
          promptKeys: PROMPT_KEYS,
          defaultPrompts: DEFAULT_PROMPTS,
          versionGuard
        })
        return
      }
      if (req.method === 'POST') {
        try {
          const raw = await readBody(req)
          const patch = raw ? JSON.parse(raw) : {}
          // v2.7: pre-parse comfy workflow CRUD patches (async work needing
          // /object_info from the endpoint, or config lookups) BEFORE applyPatch.
          if (patch.comfyWfImport && typeof patch.comfyWfImport === 'object' && typeof patch.comfyWfImport.workflow === 'string') {
            // v2.9.14: prepared imports (e.g. from /omni/comfy/history) skip
            // prepareComfyWorkflow — the API graph was already converted by the
            // user's ComfyUI frontend. Only validate the JSON is sane.
            if (patch.comfyWfImport.prepared === true) {
              let parsed = null
              try { parsed = JSON.parse(patch.comfyWfImport.workflow) } catch (e) { throw new Error('工作流不是合法 JSON：' + String(e && e.message || e).slice(0, 120)) }
              if (!parsed || typeof parsed !== 'object') throw new Error('工作流 JSON 必须是对象')
              if (patch.comfyWfImport.mapping !== undefined && patch.comfyWfImport.mapping !== null && typeof patch.comfyWfImport.mapping !== 'object') throw new Error('mapping 必须是对象')
            } else {
              const cfg0 = await loadConfig(ctx)
              const endpoint = (cfg0.imggenConfig && cfg0.imggenConfig.endpoint) || ''
              const rawInput = patch.comfyWfImport.workflow
              const prep = await prepareComfyWorkflow(rawInput, endpoint)
              const basic = extractComfyBasicConfig(prep.api, prep.mapping)
              patch.comfyWfImport.id = 'wf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5)
              patch.comfyWfImport.workflow = JSON.stringify(prep.api)
              // v2.9.15: store original UI-format JSON so custom nodes that access
              // extra_data.extra_pnginfo.workflow (WidgetToString, Image Saver Metadata)
              // can run. API-format imports have no UI format → uiWorkflow stays unset.
              if (prep.format === 'ui') patch.comfyWfImport.uiWorkflow = rawInput
              patch.comfyWfImport.mapping = prep.mapping
              patch.comfyWfImport.steps = basic.steps
              patch.comfyWfImport.cfg = basic.cfg
              patch.comfyWfImport.scheduler = basic.scheduler
              patch.comfyWfImport.seed = basic.seed
            }
          }
          if (patch.comfyWfAutoMap && typeof patch.comfyWfAutoMap === 'object' && typeof patch.comfyWfAutoMap.id === 'string') {
            const cfg0 = await loadConfig(ctx)
            const wf = (cfg0.comfyWorkflows || []).find(w => w.id === patch.comfyWfAutoMap.id)
            if (wf && typeof wf.workflow === 'string' && wf.workflow !== '') {
              const api = JSON.parse(wf.workflow)
              patch.comfyWfAutoMap.mapping = detectComfyMapping(api)
            }
          }
          if (patch.comfyWfUpdateJson && typeof patch.comfyWfUpdateJson === 'object' && typeof patch.comfyWfUpdateJson.id === 'string' && typeof patch.comfyWfUpdateJson.workflow === 'string') {
            const cfg0 = await loadConfig(ctx)
            const endpoint = (cfg0.imggenConfig && cfg0.imggenConfig.endpoint) || ''
            const rawInput = patch.comfyWfUpdateJson.workflow
            const prep = await prepareComfyWorkflow(rawInput, endpoint)
            patch.comfyWfUpdateJson.workflow = JSON.stringify(prep.api)
            if (prep.format === 'ui') patch.comfyWfUpdateJson.uiWorkflow = rawInput
          }
          const cfg = await loadConfig(ctx)
          const next = applyPatch(cfg, patch)
          await storeConfig(ctx, next)
          await syncToolRegistration()
          void syncBuilderCommand(ctx)
          jsonOut(res, 200, { ok: true, config: masked(next), path: await configFile(ctx), visible: isVlmLive(next), twinVisible: isVlmLive(next), imggenVisible: isImggenLive(next), videoVisible: isVideoLive(next), videoTools: (Array.isArray(next.videoCards) ? next.videoCards : []).map(c => ({ id: c.id, name: c.name, type: c.type, toolName: c.toolName, source: c.source === 'ai' ? 'ai' : 'user', visible: isVideoLive(next) && c.enabled !== false && isVideoConfigValid(c.config) })), videoCardLimit: clampVideoCardLimit(next.videoCardLimit), videoBuilderEnabled: next.videoBuilderEnabled !== false, fallbackConfig: masked(next).fallbackConfig, fallbackVisible: fallbackHasModels(next), globalConfig: masked(next).globalConfig })
        } catch (e) {
          jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
        }
        return
      }
      jsonOut(res, 405, { ok: false, error: 'method not allowed' })
    }
  })

  bind({
    kind: 'exact',
    path: '/omni/models',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        // v2.8: video model list (async protocols expose /models on the OpenAI
        // compatible layer or DashScope /api/v1/services/aigc/video-generation)
        if (args.video === true) {
          const cards = Array.isArray(cfg.videoCards) ? cfg.videoCards : []
          const card = (args.cardId ? cards.find(c => c.id === args.cardId) : null) || cards.find(c => c.enabled !== false && isVideoConfigValid(c.config)) || cards[0]
          if (!card || !card.config) return jsonOut(res, 400, { ok: false, error: 'no video card found' })
          const vc = card.config
          const vmeta = VIDEO_PROVIDERS[vc.provider]
          let endpoint = (vmeta && vmeta.fixedUrl) ? vmeta.endpoint : (args.endpoint && typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : vc.endpoint)
          const protocol = vc.protocol
          const apiKey = args.apiKey && typeof args.apiKey === 'string' && args.apiKey.length ? args.apiKey : vc.apiKey
          if (!endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint，请先在上方填入端点 URL' })
          let url = ''
          const h = { Accept: 'application/json' }
          if (protocol === 'kling-video') {
            const [ak, sk] = String(apiKey || '').split('|')
            if (ak && sk) h.Authorization = 'Bearer ' + klingJwt(ak, sk)
            // 可灵无模型列表接口：走 text2video 只返回模型参数校验（列表为空由 UI 兜底）
            url = String(endpoint).trim().replace(/\/+$/, '') + '/v1/videos/text2video'
          } else if (protocol === 'dashscope-video') {
            // 百炼原生模型列表：必须用 /api/v1/models（文档第6章）。
            // OpenAI 兼容端点 /compatible-mode/v1/models 仅含对话类模型、不含视频模型。
            // dashscopeVideoBase 会把用户链接里不适配视频接口的兼容后缀
            // （如 /compatible-mode/v1）在程序内部替换为原生 /api/v1 路径。
            if (apiKey) h.Authorization = 'Bearer ' + apiKey
            url = dashscopeModelsUrl({ provider: vc.provider, endpoint })
          } else {
            if (apiKey) h.Authorization = 'Bearer ' + apiKey
            let base = String(endpoint).trim().replace(/\/+$/, '')
            if (!/\/v[0-9]+$/.test(base)) base = base + '/v1'
            url = base + '/models'
          }
          const r = await httpJson(url, 'GET', h, undefined, 30000)
          if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
          const body = r.body && typeof r.body === 'object' ? r.body : {}
          let ids = []
          if (body.output && Array.isArray(body.output.models)) {
            // 百炼原生 /api/v1/models 响应（文档第6章）
            ids = parseDashscopeModelList(body)
          } else if (Array.isArray(body.data)) {
            ids = body.data.map((d) => (d && (d.id || d.name)) || '').filter((s) => typeof s === 'string' && s.length > 0)
          } else if (Array.isArray(body.models)) {
            ids = body.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
          } else if (Array.isArray(body.ids)) {
            ids = body.ids.filter((s) => typeof s === 'string')
          }
          if (vc.filterVideoModels !== false) {
            ids = filterVideoModelIds(ids)
          }
          return jsonOut(res, 200, { ok: true, models: ids.slice(0, 100) })
        }
        if (args.imggen === true) {
          const igc = cfg.imggenConfig || defaultImggenConfig()
          const meta = PROVIDERS[igc.provider]
          let endpoint = (meta && meta.fixedUrl) ? meta.endpoint : (args.endpoint && typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : igc.endpoint)
          const protocol = (meta && meta.fixedUrl) ? 'openai-images' : (args.protocol || igc.protocol || 'openai-images')
          // ComfyUI: model list comes from /object_info/CheckpointLoaderSimple (checkpoint filenames,
          // which never contain the literal "image" — so the /image/i filter below must be skipped).
          if (protocol === 'comfyui-image') {
            if (!endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint，请先在上方填入端点 URL' })
            const base = String(endpoint).trim().replace(/\/+$/, '')
            const h = { Accept: 'application/json', ...(igc.apiKey ? { Authorization: 'Bearer ' + igc.apiKey } : {}) }
            // v2.8: pull checkpoint + unet + vae + clip lists in one shot. Each node
            // is fetched independently; a 404/error degrades gracefully to an empty list
            // (the UI just hides that dropdown) instead of failing the whole request.
            const oiFetch = async (className) => {
              try {
                const r = await httpJson(base + '/object_info/' + className, 'GET', h, undefined, 30000)
                if (!r.ok || !r.body || typeof r.body !== 'object') return []
                const def = r.body[className]
                const reqd = def && def.input && def.input.required
                const fieldName = className === 'CheckpointLoaderSimple' ? 'ckpt_name'
                  : className === 'UNETLoader' ? 'unet_name'
                  : className === 'VAELoader' ? 'vae_name'
                  : 'clip_name'
                const list = reqd && Array.isArray(reqd[fieldName]) && Array.isArray(reqd[fieldName][0]) ? reqd[fieldName][0] : []
                return list.map((x) => (Array.isArray(x) ? x[0] : x)).filter((s) => typeof s === 'string' && s.length > 0)
              } catch { return [] }
            }
            const [checkpoints, unets, vaeList, clipList] = await Promise.all([
              oiFetch('CheckpointLoaderSimple'),
              oiFetch('UNETLoader'),
              oiFetch('VAELoader'),
              oiFetch('CLIPLoader')
            ])
            return jsonOut(res, 200, {
              ok: true,
              models: checkpoints.slice(0, 200),
              unet: unets.slice(0, 200),
              vae: vaeList.slice(0, 200),
              clip: clipList.slice(0, 200)
            })
          }
          // openai 族协议要求 /v1 前缀（如 agnes-ai.cn 无 /v1 路径会被 Cloudflare 403）
          if ((protocol === 'openai-images' || protocol === 'openai-completions') && !/\/v[0-9]+$/.test(String(endpoint || ''))) {
            endpoint = endpoint + '/v1'
          }
          const apiKey = args.apiKey && typeof args.apiKey === 'string' && args.apiKey.length ? args.apiKey : igc.apiKey
          const card = { endpoint, apiKey, model: igc.model, provider: igc.provider, protocol }
          if (!card.endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint，请先在上方填入端点 URL' })
          const url = modelsUrl(card)
          if (!url) return jsonOut(res, 400, { ok: false, error: '无法根据 endpoint 推断模型列表地址' })
          const headers = protocolHeaders(card, false)
          const r = await httpJson(url, 'GET', headers, undefined, 30000)
          if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
          const body = r.body && typeof r.body === 'object' ? r.body : {}
          let ids = []
          if (Array.isArray(body.data)) {
            ids = body.data.map((d) => (d && (d.id || d.name)) || '').filter((s) => typeof s === 'string' && s.length > 0)
          } else if (Array.isArray(body.models)) {
            ids = body.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
          } else if (Array.isArray(body.ids)) {
            ids = body.ids.filter((s) => typeof s === 'string')
          }
          if (igc.filterImageModels !== false) {
            ids = ids.filter((id) => /image/i.test(id))
          }
          return jsonOut(res, 200, { ok: true, models: ids.slice(0, 100) })
        }
        if (args.fallback === true) {
          const fbCfg = cfg.fallbackConfig || defaultFallbackConfig()
          const fbMeta = FALLBACK_PROVIDERS[fbCfg.provider]
          if (!fbMeta) return jsonOut(res, 400, { ok: false, error: '未知兜底供应商' })
          const fbCard = { endpoint: fbMeta.endpoint, apiKey: '', model: '', provider: fbCfg.provider, protocol: fbMeta.protocol }
          const url = modelsUrl(fbCard)
          if (!url) return jsonOut(res, 400, { ok: false, error: '无法推断模型列表地址' })
          const headers = protocolHeaders(fbCard, false)
          const r = await httpJson(url, 'GET', headers, undefined, 30000)
          if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
          const body = r.body && typeof r.body === 'object' ? r.body : {}
          let ids = []
          if (Array.isArray(body.data)) ids = body.data.map(d => (d && (d.id || d.name)) || '').filter(s => typeof s === 'string' && s.length > 0)
          else if (Array.isArray(body.models)) ids = body.models.map(m => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
          jsonOut(res, 200, { ok: true, models: ids.slice(0, 100) })
          return
        }
        if (args.voice === true) {
          const vc = cfg.voiceConfig || defaultVoiceConfig()
          const vmeta = VOICE_PROVIDERS[vc.provider]
          const endpoint = (vmeta && vmeta.fixedUrl) ? vmeta.endpoint : (args.endpoint && typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : vc.endpoint)
          const apiKey = args.apiKey && typeof args.apiKey === 'string' && args.apiKey.length ? args.apiKey : vc.apiKey
          const provider = vc.provider
          if (!endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint' })
          if (provider === 'minimax') {
            const base = String(endpoint).trim().replace(/\/+$/, '')
            const h = { 'Content-Type': 'application/json', Accept: 'application/json' }
            if (apiKey) h.Authorization = 'Bearer ' + apiKey
            const r = await httpJson(base + '/v1/get_voice', 'POST', h, JSON.stringify({ voice_type: 'all' }), 30000)
            if (!r.ok) {
              return jsonOut(res, 200, { ok: true, voices: MINIMAX_PRESET_VOICES_FALLBACK.map(function (v) { return { id: v, name: v } }), note: 'fallback' })
            }
            const body = r.body && typeof r.body === 'object' ? r.body : {}
            if (body.base_resp && body.base_resp.status_code !== 0) {
              return jsonOut(res, 200, { ok: true, voices: MINIMAX_PRESET_VOICES_FALLBACK.map(function (v) { return { id: v, name: v } }), note: 'fallback: ' + (body.base_resp.status_msg || '') })
            }
            const voices = []
            if (Array.isArray(body.system_voice)) body.system_voice.forEach(function (v) { voices.push({ id: v.voice_id, name: '[系统] ' + (v.voice_name || v.voice_id) }) })
            if (Array.isArray(body.voice_generation)) body.voice_generation.forEach(function (v) { voices.push({ id: v.voice_id, name: '[生成] ' + v.voice_id }) })
            if (Array.isArray(body.voice_cloning)) body.voice_cloning.forEach(function (v) { voices.push({ id: v.voice_id, name: '[复刻] ' + v.voice_id }) })
            return jsonOut(res, 200, { ok: true, voices: voices.length > 0 ? voices : MINIMAX_PRESET_VOICES_FALLBACK.map(function (v) { return { id: v, name: v } }) })
          }
          if (provider === 'indextts') {
            const base = String(endpoint).trim().replace(/\/+$/, '')
            const h = { Accept: 'application/json' }
            if (apiKey) h.Authorization = 'Bearer ' + apiKey
            const r = await httpJson(base + '/api/v1/voices', 'GET', h, undefined, 30000)
            if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
            const body = r.body
            let voices = []
            if (Array.isArray(body)) {
              voices = body.map(function (v) { return typeof v === 'string' ? { id: v, name: v } : (v && typeof v === 'object' ? { id: v.id || v.name || v.voice_id || String(v), name: v.name || v.id || v.voice_id || String(v) } : { id: String(v), name: String(v) }) })
            } else if (body && typeof body === 'object') {
              voices = Object.keys(body).map(function (k) { return { id: k, name: k } })
            }
            return jsonOut(res, 200, { ok: true, voices: voices })
          }
          if (provider === 'voxcpm') {
            const base = String(endpoint).trim().replace(/\/+$/, '')
            const h = { Accept: 'application/json' }
            if (apiKey) h['X-API-Key'] = apiKey
            const r = await httpJson(base + '/v1/audio/list', 'GET', h, undefined, 30000)
            if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
            const body = r.body && typeof r.body === 'object' ? r.body : {}
            const files = Array.isArray(body.files) ? body.files : (Array.isArray(body) ? body : [])
            const voices = files.map(function (f) { return typeof f === 'string' ? { id: f, name: f } : (f && typeof f === 'object' ? { id: f.id || f.name || f.path || String(f), name: f.name || f.id || f.path || String(f) } : { id: String(f), name: String(f) }) })
            return jsonOut(res, 200, { ok: true, voices: voices })
          }
          if (provider === 'tts-webui') {
            let base = String(endpoint).trim().replace(/\/+$/, '')
            if (!/\/v[0-9]+$/.test(base)) base = base + '/v1'
            const r = await httpJson(base + '/models', 'GET', { Accept: 'application/json' }, undefined, 30000)
            if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
            const body = r.body && typeof r.body === 'object' ? r.body : {}
            const voices = Array.isArray(body.data) ? body.data.map(function (d) { return { id: d.id || d.name, name: d.id || d.name } }) : (Array.isArray(body.models) ? body.models.map(function (m) { return typeof m === 'string' ? { id: m, name: m } : { id: m.id || m.name, name: m.id || m.name } }) : [])
            return jsonOut(res, 200, { ok: true, voices: voices })
          }
          return jsonOut(res, 200, { ok: true, voices: [], note: 'no fetch API for ' + provider })
        }
        // v2.13: STT model list — one protocol (openai-stt) across providers.
        if (args.stt === true) {
          const sc = cfg.voiceConfigStt || defaultSttConfig()
          const meta = STT_PROVIDERS[sc.provider]
          let endpoint = (meta && meta.fixedUrl) ? meta.endpoint : (args.endpoint && typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : sc.endpoint)
          const apiKey = args.apiKey && typeof args.apiKey === 'string' && args.apiKey.length ? args.apiKey : sc.apiKey
          if (!endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint，请先在上方填入端点 URL' })
          let base = String(endpoint).trim().replace(/\/+$/, '')
          if (!/\/v[0-9]+$/.test(base)) base = base + '/v1'
          const h = { Accept: 'application/json' }
          if (apiKey) h.Authorization = 'Bearer ' + apiKey
          const r = await httpJson(base + '/models', 'GET', h, undefined, 30000)
          if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
          const body = r.body && typeof r.body === 'object' ? r.body : {}
          let ids = []
          if (Array.isArray(body.data)) {
            ids = body.data.map((d) => (d && (d.id || d.name)) || '').filter((s) => typeof s === 'string' && s.length > 0)
          } else if (Array.isArray(body.models)) {
            ids = body.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
          } else if (Array.isArray(body.ids)) {
            ids = body.ids.filter((s) => typeof s === 'string')
          }
          return jsonOut(res, 200, { ok: true, models: filterSttModelIds(ids).slice(0, 100) })
        }
        const saved = (Array.isArray(cfg.apis) ? cfg.apis : []).find((a) => a.id === args.cardId) || null
        let provider = args.provider || (saved && saved.provider) || 'custom'
        if (!PROVIDER_IDS.includes(provider)) provider = 'custom'
        const meta = PROVIDERS[provider]
        // 固定供应商：endpoint/protocol 用内置值（不看存储值或前端传值，避免切换供应商后残留旧值）
        let protocol = (meta && meta.fixedUrl) ? meta.protocol : (args.protocol || (saved && saved.protocol) || 'openai-completions')
        if (!PROTOCOLS.includes(protocol)) protocol = 'openai-completions'
        let endpoint = (meta && meta.fixedUrl) ? meta.endpoint : (args.endpoint && typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint.trim() : (saved ? saved.endpoint : ''))
        let apiKey = args.apiKey && typeof args.apiKey === 'string' && args.apiKey.length ? args.apiKey : (saved ? saved.apiKey : '')
        const card = { endpoint, apiKey, model: (saved ? saved.model : ''), provider, protocol }
        if (!card.endpoint) return jsonOut(res, 400, { ok: false, error: '未配置 endpoint，请先在上方填入端点 URL' })
        const url = modelsUrl(card)
        if (!url) return jsonOut(res, 400, { ok: false, error: '无法根据 endpoint 推断模型列表地址' })
        const headers = protocolHeaders(card, false)
        const r = await httpJson(url, 'GET', headers, undefined, 30000)
        if (!r.ok) return jsonOut(res, 200, { ok: false, error: 'HTTP ' + r.status + ': ' + r.message })
        const body = r.body && typeof r.body === 'object' ? r.body : {}
        let ids = []
        if (Array.isArray(body.data)) {
          ids = body.data.map((d) => (d && (d.id || d.name)) || '').filter((s) => typeof s === 'string' && s.length > 0)
        } else if (Array.isArray(body.models)) {
          ids = body.models.map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || '')).filter(Boolean)
        } else if (Array.isArray(body.ids)) {
          ids = body.ids.filter((s) => typeof s === 'string')
        }
        jsonOut(res, 200, { ok: true, models: ids.slice(0, 100) })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.9.15: /omni/comfy/history route removed — file import is the sole path now.

  bind({
    kind: 'exact',
    path: '/omni/key',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        if (args.video === true) {
          const cards = Array.isArray(cfg.videoCards) ? cfg.videoCards : []
          const card = (args.cardId ? cards.find(c => c.id === args.cardId) : null) || cards.find(c => c.enabled !== false && isVideoConfigValid(c.config)) || cards[0]
          if (!card || !card.config) return jsonOut(res, 200, { ok: true, apiKey: '' })
          return jsonOut(res, 200, { ok: true, apiKey: card.config.apiKey || '' })
        }
        if (args.imggen === true) {
          const igc = cfg.imggenConfig || defaultImggenConfig()
          return jsonOut(res, 200, { ok: true, apiKey: igc.apiKey || '' })
        }
        if (args.voice === true) {
          const vc = cfg.voiceConfig || defaultVoiceConfig()
          return jsonOut(res, 200, { ok: true, apiKey: vc.apiKey || '' })
        }
        if (args.stt === true) {
          return jsonOut(res, 200, { ok: true, apiKey: (cfg.voiceConfigStt || defaultSttConfig()).apiKey || '' })
        }
        const card = (Array.isArray(cfg.apis) ? cfg.apis : []).find((a) => a.id === args.cardId)
        if (!card) return jsonOut(res, 404, { ok: false, error: 'card not found' })
        jsonOut(res, 200, { ok: true, apiKey: card.apiKey || '' })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  bind({
    kind: 'exact',
    path: '/omni/reset',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      // v1.3 无持久活动状态，保留为 no-op 兼容
      const cfg = await loadConfig(ctx)
      jsonOut(res, 200, { ok: true,       visible: isVlmLive(cfg) })
    }
  })

  // v2.9.2: local voice library — unified reference-audio storage for the
  // 参考音频 row. Stores uploaded samples as files under <configDir>/voice-library/
  // and a manifest in cfg.voiceLibrary (persisted via storeConfig). No cloud
  // clone API: mimo voiceclone reads the local sample path → base64 inline
  // (runMimoTts). ponytail: per-provider cloud clone is a follow-up.
  function voiceLibraryDir() { return join(dirname(configFile()), 'voice-library') }
  function sanitizeRefName(name) {
    return String(name == null ? '' : name).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 64) || 'reference'
  }
  function dedupRefName(base, existing) {
    const taken = Array.isArray(existing) ? existing : []
    if (taken.indexOf(base) < 0) return base
    let n = 1
    while (taken.indexOf(base + '（' + n + '）') >= 0) n++
    return base + '（' + n + '）'
  }
  function refExtForMime(mime) {
    const m = String(mime || '').toLowerCase()
    if (m.indexOf('mpeg') >= 0 || m.indexOf('mp3') >= 0) return '.mp3'
    if (m.indexOf('wav') >= 0) return '.wav'
    if (m.indexOf('ogg') >= 0) return '.ogg'
    if (m.indexOf('flac') >= 0) return '.flac'
    if (m.indexOf('m4a') >= 0) return '.m4a'
    return '.wav'
  }
  bind({
    kind: 'exact',
    path: '/omni/voice-library',
    handler: async (req, res) => {
      try {
        const cfg = await loadConfig(ctx)
        let lib = Array.isArray(cfg.voiceLibrary) ? cfg.voiceLibrary.filter(e => e && typeof e === 'object') : []
        if (req.method === 'GET') return jsonOut(res, 200, { ok: true, library: lib })
        if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const dir = voiceLibraryDir()
        mkdirSync(dir, { recursive: true })
        // list query
        if (args.list === true) return jsonOut(res, 200, { ok: true, library: lib })
        // delete by name
        if (args.delete) {
          const name = String(args.delete)
          const entry = lib.find(e => e.name === name)
          if (entry && entry.path) { try { unlinkSync(entry.path) } catch (e2) { /* best-effort */ } }
          cfg.voiceLibrary = lib.filter(e => e.name !== name)
          await storeConfig(ctx, cfg)
          return jsonOut(res, 200, { ok: true, library: cfg.voiceLibrary })
        }
        // rename by name
        if (args.rename && args.rename.from) {
          const from = String(args.rename.from)
          const entry = lib.find(e => e.name === from)
          if (!entry) return jsonOut(res, 404, { ok: false, error: 'entry not found' })
          const to = dedupRefName(sanitizeRefName(args.rename.to), lib.filter(e => e.name !== from).map(e => e.name))
          const ext = entry.ext || refExtForMime(entry.mime)
          const newPath = join(dir, to + ext)
          try { renameSync(entry.path, newPath) } catch (e2) { /* fall through */ }
          entry.name = to; entry.path = newPath; entry.ext = ext
          cfg.voiceLibrary = lib
          await storeConfig(ctx, cfg)
          return jsonOut(res, 200, { ok: true, entry: entry, library: cfg.voiceLibrary })
        }
        // upload (base64 + name + mime)
        const base64 = String(args.base64 || '')
        if (!base64) return jsonOut(res, 400, { ok: false, error: 'missing base64 audio data' })
        const mime = String(args.mime || 'audio/wav')
        const ext = refExtForMime(mime)
        const name = dedupRefName(sanitizeRefName(args.name || 'reference'), lib.map(e => e.name))
        let buf
        try { buf = Buffer.from(base64, 'base64') } catch (e) { return jsonOut(res, 400, { ok: false, error: 'base64 decode failed' }) }
        if (!buf || buf.length === 0) return jsonOut(res, 400, { ok: false, error: 'decoded audio is empty' })
        const path = join(dir, name + ext)
        writeFileSync(path, buf)
        const entry = { id: 'vl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: name, path: path, ext: ext, size: buf.length, mime: mime, createdAt: Date.now() }
        cfg.voiceLibrary = lib.concat([entry])
        await storeConfig(ctx, cfg)
        return jsonOut(res, 200, { ok: true, entry: entry, library: cfg.voiceLibrary })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.13.1: TTS panel self-test — synthesize into the OS temp dir, read to
  // base64, delete the temp file immediately. The audio never touches the
  // user's disk/workspace and is never stored long-term (memory only).
  bind({
    kind: 'exact',
    path: '/omni/tts/test',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const vc = cfg.voiceConfig || defaultVoiceConfig()
        if (!isVoiceConfigValid(vc)) return jsonOut(res, 400, { ok: false, error: '语音配置无效（请到设置页「语音」面板配置完整的 API）' })
        const text = String(args.text || '').trim()
        if (!text) return jsonOut(res, 400, { ok: false, error: '缺少 text（要合成的文本）' })
        const outDir = join(tmpdir(), 'omni-tts-test')
        const synthArgs = { text: text, voice: args.voice, style: args.style, output_dir: outDir }
        // exec = {agent:{}} (no cwd) — viable because output_dir is absolute
        // (resolveTtsOutputDir never asks for the session cwd in that case).
        const synth = await dispatchTtsSynthesis(vc, synthArgs, { agent: {} }, cfg)
        let base64 = ''
        try {
          if (synth && synth.path) base64 = readFileSync(synth.path).toString('base64')
        } finally {
          if (synth && synth.path) { try { unlinkSync(synth.path) } catch { /* best-effort */ } }
        }
        const format = (synth && synth.format) || 'wav'
        const mime = ({ mp3: 'audio/mpeg', pcm: 'audio/pcm', pcm16: 'audio/pcm' })[format] || 'audio/wav'
        jsonOut(res, 200, { ok: true, base64: base64, mime: mime, model: (synth && synth.model) || '', format: format })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.13: STT panel mic test. Accepts base64 audio ONLY — no {path} branch on
  // purpose: an arbitrary absolute-path read would be uploaded straight to a
  // third-party STT endpoint (same reasoning as /omni/media's isInside guard).
  bind({
    kind: 'exact',
    path: '/omni/stt/test',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const sc = cfg.voiceConfigStt || defaultSttConfig()
        if (!isSttConfigValid(sc)) return jsonOut(res, 400, { ok: false, error: 'STT 配置无效（请到设置页「语音 → STT」填写端点与模型' + (STT_PROVIDERS[sc.provider] && STT_PROVIDERS[sc.provider].keyRequired !== false ? '、Key' : '') + '）' })
        const limit = sttSizeLimitFor(sc)
        const b64 = typeof args.base64 === 'string' ? args.base64 : ''
        if (!b64) return jsonOut(res, 400, { ok: false, error: '缺少 base64（录音音频）' })
        // Length pre-check BEFORE buffering: reject an oversize body up front
        // instead of decoding a giant string into memory first.
        if (b64.length > Math.ceil(limit * 4 / 3) + 1024) {
          return jsonOut(res, 400, { ok: false, error: '音频超过 ' + Math.round(limit / 1024 / 1024) + 'MB 上限（' + sc.provider + '）。建议先压缩或切片，或改用本地 FunASR/自定义服务' })
        }
        const buffer = Buffer.from(b64, 'base64')
        const filename = String(args.name || '').trim() || 'recording.webm'
        if (!buffer || buffer.length === 0) return jsonOut(res, 400, { ok: false, error: '解码后音频为空' })
        if (buffer.length > limit) {
          return jsonOut(res, 400, { ok: false, error: '音频超过 ' + Math.round(limit / 1024 / 1024) + 'MB 上限（' + sc.provider + '）。建议先压缩或切片，或改用本地 FunASR/自定义服务' })
        }
        if (!sttFormatAllowed(filename, buffer)) {
          return jsonOut(res, 400, { ok: false, error: '不支持的音频格式：' + filename + '（支持 ' + STT_AUDIO_EXTS.join('/') + '）' })
        }
        const result = await transcribeBuffer(sc, buffer, filename)
        const mode = sc.outputMode || 'text'
        let filePath = ''
        if ((mode === 'srt' || mode === 'vtt') && result && result.ok && result.text) {
          filePath = sttSaveSubtitle(result.text, mode, dirname(configFile()), 'stt-test')
        }
        jsonOut(res, 200, {
          ok: true,
          text: (result && result.text) || '',
          language: (result && result.language) || '',
          filePath,
          duration: result && result.duration,
          segments: (result && result.segments) || []
        })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.9.3: minimax voice clone — two-step (upload + voice_clone). Clone-only: the
  // panel calls this to register a voice_id; the AI tool (clone_voice) also
  // calls doMinimaxClone then synthesizes separately. Region-aware (cn/global).
  bind({
    kind: 'exact',
    path: '/omni/minimax/clone',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const vc = cfg.voiceConfig || defaultVoiceConfig()
        if (!isVoiceConfigValid(vc) || vc.provider !== 'minimax') return jsonOut(res, 400, { ok: false, error: '语音配置无效或非 minimax 供应商' })
        const refPath = String(args.ref_audio_path || '').trim()
        const voiceId = String(args.voice_id || '').trim()
        if (!voiceId) return jsonOut(res, 400, { ok: false, error: '缺少 voice_id（自定义音色 id）' })
        let finalRefPath = refPath
        if (!finalRefPath && args.base64) {
          // panel file-picker path: write the base64 to a temp file under the voice-library dir
          const dir = voiceLibraryDir()
          mkdirSync(dir, { recursive: true })
          const ext = refExtForMime(args.mime || 'audio/wav')
          const tmpName = 'mmclone_' + Date.now().toString(36) + ext
          finalRefPath = join(dir, tmpName)
          let buf
          try { buf = Buffer.from(args.base64, 'base64') } catch (e) { return jsonOut(res, 400, { ok: false, error: 'base64 解码失败' }) }
          if (!buf || buf.length === 0) return jsonOut(res, 400, { ok: false, error: '解码后音频为空' })
          writeFileSync(finalRefPath, buf)
        }
        if (!finalRefPath) return jsonOut(res, 400, { ok: false, error: '缺少 ref_audio_path 或 base64（参考音频）' })
        if (!existsSync(finalRefPath)) return jsonOut(res, 400, { ok: false, error: '参考音频文件不存在: ' + finalRefPath })
        const r = await doMinimaxClone(vc, finalRefPath, voiceId, args.text || '', args.model || '')
        jsonOut(res, 200, { ok: true, voice_id: r.voice_id, file_id: r.file_id, demo_audio: r.demo_audio })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.9.9: doubao voice clone — uses active doubao clone preset defaults + AI overrides
  bind({
    kind: 'exact', path: '/omni/doubao/clone',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const vc = cfg.voiceConfig || defaultVoiceConfig()
        if (!isVoiceConfigValid(vc) || vc.provider !== 'doubao') return jsonOut(res, 400, { ok: false, error: '语音配置无效或非 doubao 供应商' })
        // v2.9.9: use active doubao clone preset as defaults
        const dcp = (cfg.doubaoClonePresets || []).find((p) => p.id === cfg.activeDoubaoClonePreset) || {}
        const voiceId = String(args.voice_id || args.custom_speaker_id || dcp.speakerId || '').trim()
        if (!voiceId) return jsonOut(res, 400, { ok: false, error: '缺少 voice_id（请在音色预设中配置 speaker_id 或在请求中提供）' })
        let finalRefPath = String(args.ref_audio_path || dcp.refAudioPath || '').trim()
        if (!finalRefPath && args.base64) {
          const dir = voiceLibraryDir()
          mkdirSync(dir, { recursive: true })
          const ext = refExtForMime(args.mime || 'audio/wav')
          finalRefPath = join(dir, 'dbclone_' + Date.now().toString(36) + ext)
          const buf = Buffer.from(args.base64, 'base64')
          if (!buf || buf.length === 0) return jsonOut(res, 400, { ok: false, error: 'base64 解码失败' })
          writeFileSync(finalRefPath, buf)
        }
        if (!finalRefPath) return jsonOut(res, 400, { ok: false, error: '缺少 ref_audio_path（请在音色预设中配置参考音频路径）' })
        if (!existsSync(finalRefPath)) return jsonOut(res, 400, { ok: false, error: '参考音频文件不存在: ' + finalRefPath })
        // v2.9.11: use doubaoClonePreset's appId/accessToken (not voiceConfig's)
        // v2.9.13: 复刻区为唯一凭据源（不复用上方 vc，防 V1/V3 凭据串用）
        const cloneVc = Object.assign({}, vc)
        cloneVc.appId = dcp.appId || ''
        cloneVc.accessKey = dcp.accessToken || ''
        cloneVc.apiKey = dcp.apiKey || ''
        if (args.app_id) cloneVc.appId = args.app_id
        if (args.access_key) cloneVc.accessKey = args.access_key
        // v2.9.13: 复刻区协议优先（克隆与生成区各自独立）
        const r = await doDoubaoClone(cloneVc, finalRefPath, voiceId, args.text || '', dcp.cloneModel || args.clone_model || 'seed-icl-2.0', dcp.apiVersion || vc.apiVersion || 'v1')
        // v2.9.9: update the active preset with the speakerId if it changed
        if (dcp.speakerId !== voiceId && dcp.id) {
          const dcp2 = (cfg.doubaoClonePresets || []).find((p) => p.id === cfg.activeDoubaoClonePreset)
          if (dcp2) { dcp2.speakerId = voiceId; dcp2.refAudioPath = finalRefPath; await storeConfig(ctx, cfg) }
        }
        jsonOut(res, 200, { ok: true, speaker_id: r.speaker_id, status: r.status, demo_audio: r.demo_audio })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.10: indextts voice clone — POST /api/v1/upload via doIndexTtsClone
  bind({
    kind: 'exact', path: '/omni/indextts/clone',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const vc = cfg.voiceConfig || defaultVoiceConfig()
        if (!isVoiceConfigValid(vc) || vc.provider !== 'indextts') return jsonOut(res, 400, { ok: false, error: '语音配置无效或非 indextts 供应商' })
        let refPath = String(args.ref_audio_path || '').trim()
        if (!refPath && args.base64) {
          const dir = voiceLibraryDir()
          mkdirSync(dir, { recursive: true })
          const ext = refExtForMime(args.mime || 'audio/wav')
          refPath = join(dir, 'idxclone_' + Date.now().toString(36) + ext)
          const buf = Buffer.from(args.base64, 'base64')
          if (!buf || buf.length === 0) return jsonOut(res, 400, { ok: false, error: 'base64 解码失败' })
          writeFileSync(refPath, buf)
        }
        if (!refPath) return jsonOut(res, 400, { ok: false, error: '缺少 ref_audio_path 或 base64（参考音频）' })
        if (!existsSync(refPath)) return jsonOut(res, 400, { ok: false, error: '参考音频文件不存在: ' + refPath })
        const r = await doIndexTtsClone(vc, refPath, ctx)
        jsonOut(res, 200, { ok: true, voice_id: r.voice_id })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.10: voxcpm voice clone — POST /v1/audio/upload via doVoxCpmClone
  bind({
    kind: 'exact', path: '/omni/voxcpm/clone',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const cfg = await loadConfig(ctx)
        const vc = cfg.voiceConfig || defaultVoiceConfig()
        if (!isVoiceConfigValid(vc) || vc.provider !== 'voxcpm') return jsonOut(res, 400, { ok: false, error: '语音配置无效或非 voxcpm 供应商' })
        let refPath = String(args.ref_audio_path || '').trim()
        if (!refPath && args.base64) {
          const dir = voiceLibraryDir()
          mkdirSync(dir, { recursive: true })
          const ext = refExtForMime(args.mime || 'audio/wav')
          refPath = join(dir, 'voxclone_' + Date.now().toString(36) + ext)
          const buf = Buffer.from(args.base64, 'base64')
          if (!buf || buf.length === 0) return jsonOut(res, 400, { ok: false, error: 'base64 解码失败' })
          writeFileSync(refPath, buf)
        }
        if (!refPath) return jsonOut(res, 400, { ok: false, error: '缺少 ref_audio_path 或 base64（参考音频）' })
        if (!existsSync(refPath)) return jsonOut(res, 400, { ok: false, error: '参考音频文件不存在: ' + refPath })
        const r = await doVoxCpmClone(vc, refPath, ctx)
        jsonOut(res, 200, { ok: true, voice_id: r.voice_id })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // About panel — "Check for Updates": compare local package.json version
  // against GitHub release / tag / raw package.json on main.
  bind({
    kind: 'exact',
    path: '/omni/update-check',
    handler: async (req, res) => {
      if (req.method !== 'GET') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const remote = await fetchRemoteVersion()
        if (!remote) {
          return jsonOut(res, 200, {
            ok: true,
            local: pkgVersion,
            remote: null,
            hasUpdate: false,
            error: 'unable to fetch remote version',
            repo: GITHUB_REPO_URL
          })
        }
        const hasUpdate = compareVersions(remote.version, pkgVersion) > 0
        jsonOut(res, 200, {
          ok: true,
          local: pkgVersion,
          remote: remote.version,
          remoteName: remote.name,
          source: remote.source,
          url: remote.url,
          publishedAt: remote.publishedAt,
          hasUpdate,
          repo: GITHUB_REPO_URL
        })
      } catch (e) {
        jsonOut(res, 200, {
          ok: true,
          local: pkgVersion,
          remote: null,
          hasUpdate: false,
          error: String(e && e.message || e),
          repo: GITHUB_REPO_URL
        })
      }
    }
  })

  // v1.9: returns all live models grouped by provider, for the mirror-card
  // dropdown. Excludes twin routes (auto-vision / *-omni-workstation / *-vision /
  // omni-workstation-m-*) so the dropdown only shows original models.
  bind({
    kind: 'exact',
    path: '/omni/all-models',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const groups = []
        let providers = []
        try {
          providers = ctx.llm.listProviders()
            .map((e) => (e && typeof e.id === 'string' ? e.id : ''))
            .filter(Boolean)
        } catch { providers = [] }
        for (const provider of providers) {
          if (provider === 'auto-vision' || provider.endsWith('-omni-workstation') || provider.endsWith('-vision') || provider.startsWith('omni-workstation-m-')) continue
          let providerName = provider
          try {
            const ai = ctx.llm.registration(provider).adapter
            const info = ai && typeof ai.providerInfo === 'function' ? ai.providerInfo(provider) : undefined
            if (info && info.name) providerName = info.name
          } catch { /* keep id as name */ }
          let models = []
          try {
            const adapter = ctx.llm.registration(provider).adapter
            const listed = await adapter.listModels(provider)
            models = (Array.isArray(listed) ? listed : [])
              .map((m) => ({ id: m.id || m.name || '', name: m.name || m.id || '' }))
              .filter((m) => m.id.length > 0)
          } catch { models = [] }
          if (models.length > 0) groups.push({ provider, providerName, models })
        }
        jsonOut(res, 200, { ok: true, groups })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })

  // v2.12: browser byte channel for show_video's in-chat player. Plain
  // base64 JSON, no Range (probed in T2: a 2.29 MB mp4 reaches readyState 4).
  // Path must resolve inside the live session workspace root, else 403.
  // v0.1.1: `sessionId` is optional — present it selects that session's own
  // root; absent (or unknown) falls back to the most recently written one.
  bind({
    kind: 'exact',
    path: '/omni/media',
    handler: async (req, res) => {
      if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method not allowed' })
      try {
        const raw = await readBody(req)
        const args = raw ? JSON.parse(raw) : {}
        const requested = String(args.path || '').trim()
        if (!requested) return jsonOut(res, 400, { ok: false, error: 'missing path' })
        const root = mediaRoot(args.sessionId)
        if (!root) return jsonOut(res, 403, { ok: false, error: '当前会话未打开工作区，无法读取媒体文件' })
        const resolved = isAbsolute(requested) ? resolve(requested) : resolve(root, requested)
        if (!isInside(root, resolved)) return jsonOut(res, 403, { ok: false, error: '拒绝访问工作区之外的路径：' + requested })
        const stat = statSync(resolved)
        if (stat.size > MAX_MEDIA_SERVE_BYTES) {
          return jsonOut(res, 413, { ok: false, error: '视频过大（' + Math.round(stat.size / 1024 / 1024) + 'MB），超过 ' + Math.round(MAX_MEDIA_SERVE_BYTES / 1024 / 1024) + 'MB 上限，无法在对话中展示' })
        }
        const buf = readFileSync(resolved)
        const kind = sniffMediaKind(new Uint8Array(buf))
        jsonOut(res, 200, { ok: true, mime: mediaMimeFor(resolved, kind), data: buf.toString('base64') })
      } catch (e) {
        jsonOut(res, 400, { ok: false, error: String(e && e.message || e) })
      }
    }
  })
}

export { Config, apply, inject, name, toolDef, buildAnalyzeToolDef, buildVisionCapabilityText, syncToolRegistration, rewriteImagesDeep, toolImageMarker, blocksHaveImage, sanitizeToolResultMessage, sanitizeSessionToolResults, resolveImage, askVlm, sniffMediaType, collectAttachmentRefs, makeTwinAdapter, makePerProviderTwinAdapter, makeMappingTwinAdapter, syncTwins, mirrorRouteId, mirrorDisplayName, defaultMirrorConfig, normalizeMirrorConfig, detectComfyMapping, comfyMapTarget, comfyHistoryPromptApi, comfyHistoryHint, applyPatch, masked, normalizeConfig, hasVlmCards, hasVlmChannel, isVlmLive, isImggenLive, videoLiveCards, isVideoLive, isVoiceLive, isSttLive, isMediaLive, toolkitToolNames, _resetLastSource, _setLastSource, _setLastSourceAcceptsImages, _resetVisionTools, _resetMedia, _resetStt, mediaToolDef, backupFile, storeConfig, loadConfig, VIDEO_PROVIDERS, VIDEO_PROVIDER_IDS, VIDEO_PROTOCOLS, VIDEO_ASPECT_RATIOS, defaultVideoConfig, normalizeVideoConfig, maskedVideo, isVideoConfigValid, isVoiceConfigValid, pathGet, agnesNumFrames, klingJwt, filterVideoModelIds, filterSttModelIds, buildVideoSubmit, videoPollUrl, normalizeVideoStatus, extractVideoTaskId, pollVideoOnce, minimaxResolveUrl, buildVideoToolDef, dashscopeVideoBase, dashscopeModelsUrl, parseDashscopeModelList, buildCloneVoiceToolDef, buildSpeakToolDef, buildTranscribeToolDef, dispatchTtsSynthesis, runDoubaoTts, doDoubaoClone, resolveDoubaoClonePreset, runIndexTts, doIndexTtsClone, runGptSovits, runVoxCpm, doVoxCpmClone, runTtsWebui, runMimoTts, resolveTtsOutputDir, syncBuilderCommand, clampVideoCardLimit, loadCustomAdapter, validateCustomAdapter, runCustomAdapterVideo, buildVideoBuilderGuide, VIDEO_BUILDER_CMD, CUSTOM_ADAPTER_PROTOCOL, VIDEO_CARD_HARD_MAX, sourceModelAcceptsImages, resolveVerifyReminderMode, protocolMediaBody, protocolBody, sniffMediaKind, mediaMimeFor, collectFileAttachmentRefs, resolveMedia, askMedia, protocolMediaSupported, MAX_MEDIA_SERVE_BYTES, _setMediaRootCwd, mediaRoot, isInside, STT_PROVIDERS, STT_PROVIDER_IDS, STT_PROTOCOLS, STT_OUTPUT_MODES, STT_AUDIO_EXTS, defaultSttConfig, normalizeSttConfig, maskedStt, isSttConfigValid, sttResponseFormatFor, sttEndpointFor, parseSttExtraParams, sttSizeLimitFor, sttFormatAllowed, transcribeBuffer, sttSaveSubtitle, runOpenAiStt, mergeTranscribeArgs, buildMediaToolDef, sttAudioDenyReason, nativeVisionDenyReason, fallbackHasModels, buildPromptText, promptTextFor, hasPromptOverride, normalizePrompts, DEFAULT_PROMPTS, VISION_REVIEW_PROMPT, PROMPT_KEYS, PROMPT_MAX_CHARS, nativeVisionGateArmed, compareSemverLoose, getVersionGuard, _setLiveCfg, resolveImages, collectImageRefs, pickAttachmentRef, askVlmMulti, buildProtocolText, applyPromptVars, clampAnalyzeImageMaxCount, MAX_IMAGES_TOTAL_BYTES, ANALYZE_IMAGE_MAX_HARD, ANALYZE_IMAGE_MAX_DEFAULT }

// v2.17: test-only — the prompt section provider reads this module state.
function getVersionGuard() { return { ...versionGuard } }
function _setLiveCfg(cfg) { liveCfg = cfg }
