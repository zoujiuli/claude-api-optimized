/**
 * Claude API 深度优化版 Agent
 * 集成了 prompt-caching / streaming / compaction / adaptive-thinking
 * 所有优化模式的最佳实践落地
 */
import Anthropic from "@anthropic-ai/sdk";

// ═══════════════════════════════════════════
// 1. 客户端初始化 — 支持重试配置
// ═══════════════════════════════════════════
const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  maxRetries: 3, // SDK 自动对 429/5xx 指数退避重试
});

// ═══════════════════════════════════════════
// 2. 冻结系统提示词 — Prompt Caching 关键
//    system 中不要放时间戳/UUID/用户名
//    动态上下文放到 messages 后面
// ═══════════════════════════════════════════
const SYSTEM_PROMPT = [
  {
    type: "text",
    text: `你是一个新能源行业专家助手，专注于光伏、储能、充电桩项目方案设计。`,
    // cache_control 放在 system 最后一个 block → 缓存 tools + system
    cache_control: { type: "ephemeral", ttl: "1h" },
  },
];

// ═══════════════════════════════════════════
// 3. 工具定义 — 确定排序，不要动态改变
//    (工具在位置0渲染，变化=缓存全失效)
// ═══════════════════════════════════════════
const TOOLS = [
  {
    name: "calculate_pv_generation",
    description: "计算光伏发电量：输入装机容量(kW)、峰值日照小时数(h)、系统效率",
    input_schema: {
      type: "object",
      properties: {
        capacity_kw: { type: "number", description: "装机容量 (kW)" },
        peak_sun_hours: { type: "number", description: "年均峰值日照小时数" },
        efficiency: { type: "number", description: "系统效率 (0-1)", default: 0.82 },
      },
      required: ["capacity_kw", "peak_sun_hours"],
    },
  },
  {
    name: "calculate_energy_storage",
    description: "计算储能系统配置：输入日用电量(kWh)、备电时长(h)、放电深度",
    input_schema: {
      type: "object",
      properties: {
        daily_consumption_kwh: { type: "number", description: "日用电量 (kWh)" },
        backup_hours: { type: "number", description: "备电时长 (h)" },
        dod: { type: "number", description: "放电深度 (0-1)", default: 0.9 },
      },
      required: ["daily_consumption_kwh", "backup_hours"],
    },
  },
];

// ═══════════════════════════════════════════
// 4. 多轮对话管理器 — 自动处理缓存/压缩
// ═══════════════════════════════════════════
class OptimizedConversation {
  constructor() {
    this.messages = [];
  }

  async send(userInput, options = {}) {
    // 动态上下文放在 messages 中，不污染 system
    const now = new Date().toISOString().slice(0, 10);
    this.messages.push({
      role: "user",
      content: `[当前日期: ${now}]\n\n${userInput}`,
    });

    // 流式请求 — 防 HTTP 超时，大 max_tokens 必须
    const stream = client.messages.stream({
      model: "claude-opus-4-7",
      max_tokens: 64000,
      system: SYSTEM_PROMPT,
      tools: options.tools || TOOLS,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      messages: this.messages,
      ...(this.messages.length <= 2 ? { cache_control: { type: "ephemeral" } } : {}),
    });

    // 流式输出文本
    let fullText = "";
    stream.on("text", (delta) => {
      process.stdout.write(delta);
      fullText += delta;
    });

    const message = await stream.finalMessage();

    // 保留完整 content（含 compaction blocks）
    this.messages.push({ role: "assistant", content: message.content });

    // 检查 stop_reason
    if (message.stop_reason === "tool_use") {
      const toolResults = [];
      for (const block of message.content) {
        if (block.type === "tool_use") {
          const result = await this.executeTool(block.name, block.input);
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
          });
        }
      }
      this.messages.push({ role: "user", content: toolResults });
      return this.send("", options); // 递归继续
    }

    return fullText;
  }

  async executeTool(name, input) {
    switch (name) {
      case "calculate_pv_generation": {
        const annual = input.capacity_kw * input.peak_sun_hours * (input.efficiency || 0.82) * 365;
        return JSON.stringify({
          annual_generation_kwh: Math.round(annual),
          monthly_avg_kwh: Math.round(annual / 12),
          daily_avg_kwh: Math.round(annual / 365),
        });
      }
      case "calculate_energy_storage": {
        const dod = input.dod || 0.9;
        const capacity = (input.daily_consumption_kwh * input.backup_hours) / (24 * dod);
        return JSON.stringify({
          recommended_capacity_kwh: Math.round(capacity * 100) / 100,
          usable_capacity_kwh: Math.round(capacity * dod * 100) / 100,
          backup_hours: input.backup_hours,
        });
      }
      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  }
}

// ═══════════════════════════════════════════
// 5. 缓存预热 — max_tokens=0，只写缓存不生成文本
// ═══════════════════════════════════════════
async function prewarmCache() {
  const response = await client.messages.create({
    model: "claude-opus-4-7",
    max_tokens: 0,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: "warmup" }],
  });
  console.log(
    `[Cache] warmed: wrote=${response.usage.cache_creation_input_tokens} tokens`
  );
  return response;
}

// ═══════════════════════════════════════════
// 6. 结构化输出
// ═══════════════════════════════════════════
async function structuredExtract(text) {
  const response = await client.messages.create({
    model: "claude-opus-4-7",
    max_tokens: 4096,
    messages: [
      {
        role: "user",
        content: `从以下文本提取项目关键参数:\n\n${text}`,
      },
    ],
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            project_name: { type: "string" },
            capacity_kw: { type: "number" },
            location: { type: "string" },
            annual_generation: { type: "number" },
          },
          required: ["project_name", "capacity_kw", "location", "annual_generation"],
          additionalProperties: false,
        },
      },
    },
  });

  const textBlock = response.content.find((b) => b.type === "text");
  return textBlock ? JSON.parse(textBlock.text) : null;
}

// ═══════════════════════════════════════════
// 7. 带 Compaction 的长对话
// ═══════════════════════════════════════════
async function longConversation(messages) {
  const betaMessages = [];

  async function chat(userMessage) {
    betaMessages.push({ role: "user", content: userMessage });

    const response = await client.beta.messages.create({
      betas: ["compact-2026-01-12"],
      model: "claude-opus-4-7",
      max_tokens: 16000,
      messages: betaMessages,
      context_management: {
        edits: [{ type: "compact_20260112" }],
      },
    });

    // 关键: 保留完整 response.content，不能只保留 text
    betaMessages.push({ role: "assistant", content: response.content });

    return response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
  }

  return { chat };
}

// ═══════════════════════════════════════════
// 8. 错误处理 — 用 SDK 类型化异常
// ═══════════════════════════════════════════
async function safeCall(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) {
      const retryAfter = error.response?.headers?.["retry-after"] || "60";
      console.error(`[RateLimit] retry after ${retryAfter}s`);
    } else if (error instanceof Anthropic.AuthenticationError) {
      console.error("[Auth] Invalid or missing API key");
    } else if (error instanceof Anthropic.BadRequestError) {
      console.error(`[BadRequest] ${error.message}`);
    } else if (error instanceof Anthropic.APIError) {
      console.error(`[API ${error.status}] ${error.message}`);
    } else {
      throw error;
    }
    return null;
  }
}

// ═══════════════════════════════════════════
// 9. 演示入口
// ═══════════════════════════════════════════
async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log("请设置 ANTHROPIC_API_KEY 环境变量");
    console.log("用法: $env:ANTHROPIC_API_KEY='sk-ant-...'; node agent.mjs");
    return;
  }

  console.log("=== 1. 缓存预热 ===");
  await prewarmCache();

  console.log("\n=== 2. 多轮对话 + 自动工具调用 ===");
  const conv = new OptimizedConversation();
  const answer = await safeCall(() =>
    conv.send("湖北武汉 500kW 屋顶光伏，年均峰值日照3.5小时，年发电量多少？")
  );
  console.log(`\n[Final] ${answer}`);

  console.log("\n=== 3. 结构化提取 ===");
  const extracted = await safeCall(() =>
    structuredExtract("武汉光谷产业园屋顶光伏项目，装机500kW，预计年发电50万kWh")
  );
  console.log("[Extracted]", JSON.stringify(extracted, null, 2));
}

main().catch(console.error);
