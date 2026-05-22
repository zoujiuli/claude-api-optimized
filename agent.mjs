import Anthropic from "@anthropic-ai/sdk";

// ── Constants ──
const MODEL = "claude-opus-4-7";
const BETA_COMPACT = "compact-2026-01-12";
const TOOL_PV = "calculate_pv_generation";
const TOOL_STORAGE = "calculate_energy_storage";
const MAX_MESSAGES = 200;

const today = () => new Date().toISOString().slice(0, 10);

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  maxRetries: 3,
});

const SYSTEM_PROMPT = [
  {
    type: "text",
    text: `你是一个新能源行业专家助手，专注于光伏、储能、充电桩项目方案设计。`,
    cache_control: { type: "ephemeral", ttl: "1h" },
  },
];

const TOOLS = [
  {
    name: TOOL_PV,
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
    name: TOOL_STORAGE,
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

class OptimizedConversation {
  constructor() {
    this.messages = [];
  }

  async send(userInput, options = {}) {
    this.messages.push({
      role: "user",
      content: `[当前日期: ${today()}]\n\n${userInput}`,
    });

    const stream = client.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      system: SYSTEM_PROMPT,
      tools: options.tools || TOOLS,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      messages: this.messages,
      ...(this.messages.length <= 2 ? { cache_control: { type: "ephemeral" } } : {}),
    });

    let fullText = "";
    stream.on("text", (delta) => {
      process.stdout.write(delta);
      fullText += delta;
    });

    const message = await stream.finalMessage();
    this.messages.push({ role: "assistant", content: message.content });

    if (message.stop_reason === "tool_use") {
      const toolBlocks = message.content.filter((b) => b.type === "tool_use");
      const toolResults = await Promise.all(
        toolBlocks.map(async (block) => ({
          type: "tool_result",
          tool_use_id: block.id,
          content: await this.executeTool(block.name, block.input),
        }))
      );
      this.messages.push({ role: "user", content: toolResults });

      if (this.messages.length > MAX_MESSAGES) {
        this.messages = this.messages.slice(-MAX_MESSAGES / 2);
      }
      return this.send("", options);
    }

    return fullText;
  }

  async executeTool(name, input) {
    switch (name) {
      case TOOL_PV: {
        const annual =
          input.capacity_kw * input.peak_sun_hours * (input.efficiency || 0.82) * 365;
        return JSON.stringify({
          annual_generation_kwh: Math.round(annual),
          monthly_avg_kwh: Math.round(annual / 12),
          daily_avg_kwh: Math.round(annual / 365),
        });
      }
      case TOOL_STORAGE: {
        const dod = input.dod || 0.9;
        const capacity =
          (input.daily_consumption_kwh * input.backup_hours) / (24 * dod);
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

async function prewarmCache() {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 0,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: "warmup" }],
  });
  console.log(
    `[Cache] warmed: wrote=${response.usage.cache_creation_input_tokens} tokens`
  );
  return response;
}

async function structuredExtract(text) {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    messages: [{ role: "user", content: `从以下文本提取项目关键参数:\n\n${text}` }],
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

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log("请设置 ANTHROPIC_API_KEY 环境变量");
    console.log("用法: $env:ANTHROPIC_API_KEY='sk-ant-...'; node agent.mjs");
    return;
  }

  console.log("=== 1. 缓存预热 ===");
  await safeCall(prewarmCache);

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
