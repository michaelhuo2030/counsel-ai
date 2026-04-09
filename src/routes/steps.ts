/**
 * 8步 SSE 路由处理器
 * POST /api/projects/:projectId/sessions/:sessionId/steps/:step
 */

import type { IncomingMessage, ServerResponse } from "http";
import { readBody, err } from "../utils/http.js";
import { sseHeaders, sendSSE } from "../utils/sse.js";
import {
  readStepFile,
  writeStepFile,
  writeOpinionFile,
  readAllOpinions,
  updateSessionStep,
} from "../session/manager.js";
import { chatWithFacilitator, runFacilitator, deleteFacilitatorAgent } from "../agents/facilitator.js";
import { runAllPersonas, runSelectedPersonas } from "../agents/persona-agent.js";
import { runSecretary } from "../agents/secretary.js";
import { PERSONAS } from "../personas/index.js";

export async function handleStep(
  req: IncomingMessage,
  res: ServerResponse,
  projectId: string,
  sessionId: string,
  step: string
) {
  if (req.method !== "POST") return err(res, 405, "Method Not Allowed");

  sseHeaders(res);
  sendSSE(res, { type: "step_start", step: stepNum(step) });

  try {
    switch (step) {
      case "define":    return await stepDefine(req, res, projectId, sessionId);
      case "facts":     return await stepFacts(req, res, projectId, sessionId);
      case "opinions":  return await stepOpinions(req, res, projectId, sessionId);
      case "dimensions":return await stepDimensions(req, res, projectId, sessionId);
      case "debate":    return await stepDebate(req, res, projectId, sessionId);
      case "summary":   return await stepSummary(req, res, projectId, sessionId);
      case "harvest":   return await stepHarvest(req, res, projectId, sessionId);
      default: err(res, 404, `Unknown step: ${step}`);
    }
  } catch (e: any) {
    sendSSE(res, { type: "error", message: e.message });
    res.end();
  }
}

// ─── Step 2: Facilitator 对话 ──────────────────────────────────────────────────
async function stepDefine(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const body = await readBody(req);
  const { message, lock } = JSON.parse(body);

  const sessionKey = `${projectId}/${sessionId}`;

  if (lock) {
    // 用户点"锁定" — 写文件并结束
    const lockedContent = message || "（议题已锁定）";
    await writeStepFile(projectId, sessionId, "01-defined.md", lockedContent);
    await updateSessionStep(projectId, sessionId, 1, "done");
    deleteFacilitatorAgent(sessionKey);
    sendSSE(res, { type: "step_done", step: 2 });
    res.end();
    return;
  }

  if (!message?.trim()) {
    // 首次进入：用原始输入启动 Facilitator
    const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md");
    if (!rawInput) {
      sendSSE(res, { type: "error", message: "No input found" });
      res.end();
      return;
    }
    const reply = await chatWithFacilitator(sessionKey, rawInput, res);
    sendSSE(res, { type: "step_done", step: 2 });
    res.end();
    return;
  }

  await chatWithFacilitator(sessionKey, message, res);
  sendSSE(res, { type: "step_done", step: 2 });
  res.end();
}

// ─── Step 3: 挖事实（12幕僚并行生成问题）─────────────────────────────────────
async function stepFacts(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const body = await readBody(req);
  const parsed = JSON.parse(body || "{}");

  // POST with answers — 写答案文件
  if (parsed.answers) {
    await writeStepFile(projectId, sessionId, "02-facts-answers.md", parsed.answers);
    await updateSessionStep(projectId, sessionId, 2, "done");
    sendSSE(res, { type: "step_done", step: 3 });
    res.end();
    return;
  }

  // 生成问题
  const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md") ?? "";
  const defined = await readStepFile(projectId, sessionId, "01-defined.md") ?? "";

  const prompt = `## 案主困惑\n${rawInput}\n\n## 已锁定议题\n${defined}\n\n---\n请直接提出1-2个事实性问题（无需前言，直接以问题开头）：\n- 问题必须具体可回答\n- 每个问题单独一行\n- 不要任何开场白、介绍或解释\n- 直接以"你..."或"是否..."等问句形式开始`;

  const results = await runAllPersonas(prompt, res);
  const questionsText = PERSONAS.map(p =>
    `## ${p.name}（${p.emoji}）\n${results[p.id] ?? ""}`
  ).join("\n\n");

  await writeStepFile(projectId, sessionId, "02-facts-questions.md", questionsText);
  sendSSE(res, { type: "step_done", step: 3 });
  res.end();
}

// ─── Step 4: 独立发言（12幕僚并行）──────────────────────────────────────────
async function stepOpinions(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md") ?? "";
  const defined = await readStepFile(projectId, sessionId, "01-defined.md") ?? "";
  const answers = await readStepFile(projectId, sessionId, "02-facts-answers.md") ?? "（案主未提供事实信息）";

  const prompt = `## 案主困惑\n${rawInput}\n\n## 核心议题\n${defined}\n\n## 案主补充信息\n${answers}\n\n---\n请你从自己的独特视角出发，给出最核心的判断和建议。150字以内，直接给出最重要的1-2个洞见，不要客套。`;

  const results = await runAllPersonas(prompt, res);

  // 写每个幕僚的意见文件
  for (const [personaId, text] of Object.entries(results)) {
    const persona = PERSONAS.find(p => p.id === personaId);
    if (persona) await writeOpinionFile(projectId, sessionId, persona.name, text);
  }

  await updateSessionStep(projectId, sessionId, 3, "done");
  sendSSE(res, { type: "step_done", step: 4 });
  res.end();
}

// ─── Step 5: 拆维度 ────────────────────────────────────────────────────────────
async function stepDimensions(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const opinions = await readAllOpinions(projectId, sessionId);
  const opinionsText = Object.entries(opinions)
    .map(([name, text]) => `### ${name}\n${text}`)
    .join("\n\n");

  const prompt = `以下是12位幕僚对案主议题的独立意见：\n\n${opinionsText}\n\n---\n请提炼3-6个核心冲突维度。每个维度格式：\n**维度名**：正方观点 vs 反方观点\n\n最后标注"建议辩论前3个维度"。`;

  const text = await runFacilitator(prompt, res);
  await writeStepFile(projectId, sessionId, "04-dimensions.md", text);
  await updateSessionStep(projectId, sessionId, 4, "done");
  sendSSE(res, { type: "step_done", step: 5 });
  res.end();
}

// ─── Step 6: 辩论 ─────────────────────────────────────────────────────────────
async function stepDebate(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const body = await readBody(req);
  const { dimensions = [] } = JSON.parse(body || "{}");

  // 持久化用户选择的维度
  if (dimensions.length > 0) {
    await writeStepFile(projectId, sessionId, "04-selected-dimensions.md", dimensions.join("\n"));
  }

  const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md") ?? "";
  const defined = await readStepFile(projectId, sessionId, "01-defined.md") ?? "";
  const dimensionsText = await readStepFile(projectId, sessionId, "04-dimensions.md") ?? "";
  const answers = await readStepFile(projectId, sessionId, "02-facts-answers.md") ?? "";

  // 若本次未传维度，尝试从文件读取之前的选择
  let effectiveDimensions: string[] = dimensions;
  if (effectiveDimensions.length === 0) {
    const saved = await readStepFile(projectId, sessionId, "04-selected-dimensions.md");
    if (saved?.trim()) {
      effectiveDimensions = saved.trim().split("\n").filter(Boolean);
    }
  }

  const selectedDims = effectiveDimensions.length > 0
    ? `选中辩论的维度：${effectiveDimensions.join("、")}`
    : `（使用所有维度）`;

  const prompt = `## 案主议题\n${defined}\n\n## 案主信息\n${answers}\n\n## 冲突维度\n${dimensionsText}\n\n${selectedDims}\n\n---\n请就每个选中的维度，给出你的立场（正方/反方/中间）和核心论点。100字以内。`;

  const results = await runAllPersonas(prompt, res);

  // Facilitator 提炼核心冲突
  const allPositions = Object.entries(results)
    .map(([id, text]) => {
      const persona = PERSONAS.find(p => p.id === id);
      return `### ${persona?.name ?? id}\n${text}`;
    }).join("\n\n");

  const facilitatorPrompt = `以下是幕僚的辩论发言：\n\n${allPositions}\n\n---\n请对每个维度，提炼"核心冲突点 | 正方核心论点 | 反方核心论点"，简洁有力。`;
  const summary = await runFacilitator(facilitatorPrompt, res);

  const debateContent = `# 辩论记录\n\n## 幕僚发言\n\n${allPositions}\n\n## 主持人提炼\n\n${summary}`;
  await writeStepFile(projectId, sessionId, "05-debate.md", debateContent);
  await updateSessionStep(projectId, sessionId, 5, "done");
  sendSSE(res, { type: "step_done", step: 6 });
  res.end();
}

// ─── Step 7: 汇总 ─────────────────────────────────────────────────────────────
async function stepSummary(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md") ?? "";
  const defined = await readStepFile(projectId, sessionId, "01-defined.md") ?? "";
  const answers = await readStepFile(projectId, sessionId, "02-facts-answers.md") ?? "";
  const debate = await readStepFile(projectId, sessionId, "05-debate.md") ?? "";

  const prompt = `## 原始困惑\n${rawInput}\n\n## 核心议题\n${defined}\n\n## 案主补充\n${answers}\n\n## 辩论记录\n${debate}\n\n---\n请生成完整的汇总报告（Step 7 格式）。`;

  const secretaryText = await runSecretary(prompt, res);

  await writeStepFile(projectId, sessionId, "06-summary.md", secretaryText);
  await updateSessionStep(projectId, sessionId, 6, "done");
  sendSSE(res, { type: "step_done", step: 7 });
  res.end();
}

// ─── Step 8: 摘果子 ───────────────────────────────────────────────────────────
async function stepHarvest(
  req: IncomingMessage, res: ServerResponse,
  projectId: string, sessionId: string
) {
  const body = await readBody(req);
  const { personaIds } = JSON.parse(body || "{}");

  const rawInput = await readStepFile(projectId, sessionId, "00-raw-input.md") ?? "";
  const summary = await readStepFile(projectId, sessionId, "06-summary.md") ?? "";

  // 3-5个幕僚评价案主
  const selectedIds: string[] = personaIds?.length > 0
    ? personaIds.slice(0, 5)
    : PERSONAS.slice(0, 4).map(p => p.id);

  const evalPrompt = `## 案主困惑\n${rawInput}\n\n## 本次讨论总结\n${summary}\n\n---\n请你对案主做一个直接的评价：\n1. 优点（1-2点）\n2. 盲区或风险（1-2点）\n3. 给他/她的一句话建议\n\n100字以内，直接说。`;

  const evals = await runSelectedPersonas(selectedIds, evalPrompt, res);

  // Secretary 提取 to-do
  const evalsText = Object.entries(evals)
    .map(([id, text]) => {
      const p = PERSONAS.find(x => x.id === id);
      return `### ${p?.name ?? id}\n${text}`;
    }).join("\n\n");

  const todoPrompt = `## 幕僚对案主的评价\n${evalsText}\n\n## 讨论总结\n${summary}\n\n---\n请生成 Step 8 格式的摘果子报告，包含 To-Do 清单和 User Wiki 更新。`;
  const harvestText = await runSecretary(todoPrompt, res);

  const fullHarvest = `# 摘果子\n\n## 幕僚评价\n\n${evalsText}\n\n## 秘书整理\n\n${harvestText}`;
  await writeStepFile(projectId, sessionId, "07-harvest.md", fullHarvest);

  // 解析 harvestText 中的 "User Wiki 更新" 部分并写入 user-wiki.md
  const wikiMatch = harvestText.match(
    /(?:^|\n)(?:#{1,6}\s*\*{0,2}User Wiki 更新\*{0,2}|\*{1,2}User Wiki 更新\*{1,2})\s*\n([\s\S]*?)(?=\n#{1,6}\s|\n\*{1,2}\S|$)/i
  );
  const wikiContent = wikiMatch ? wikiMatch[1].trim() : harvestText;
  await writeStepFile(projectId, sessionId, "user-wiki.md", wikiContent);

  await updateSessionStep(projectId, sessionId, 7, "done");
  sendSSE(res, { type: "step_done", step: 8 });
  res.end();
}

// ─── 工具 ──────────────────────────────────────────────────────────────────────
function stepNum(step: string): number {
  const map: Record<string, number> = {
    define: 2, facts: 3, opinions: 4,
    dimensions: 5, debate: 6, summary: 7, harvest: 8,
  };
  return map[step] ?? 0;
}
