import crypto from "node:crypto";
import fs from "node:fs";
import { detectImageMime } from "./storage.mjs";

const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024;

const STYLE_LABELS = {
  auto: "自动判断最合适的视觉风格",
  cinematic: "电影级质感、戏剧化光影与景深",
  photo: "写实摄影、自然光照、真实镜头细节",
  poster: "商业海报设计、强主体构图与视觉层次",
  anime: "高质量日系二次元插画、精致线条与光影",
  product: "电商棚拍产品摄影、干净布光与材质细节",
  illustration: "艺术概念插画、丰富笔触与氛围叙事",
  "3d": "精致 3D 渲染、全局光照与细腻材质",
};

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function cleanPromptOutput(text) {
  let out = String(text || "").trim();
  const fence = out.match(/^```(?:\w+)?\s*([\s\S]*?)```$/);
  if (fence) out = fence[1].trim();
  return out;
}

function languageInstruction(language, mode = "generate") {
  const subject = mode === "reverse" ? "复现该画面风格与内容的" : "AI 生图的";
  if (language === "en") {
    return `只输出最终可直接用于${subject}英文提示词，不要附加解释或前后缀。`;
  }
  if (language === "bilingual") {
    return `先输出完整英文${subject}提示词，再空一行给出简洁中文说明。`;
  }
  return `只输出最终可直接用于${subject}中文提示词（可保留少量精确摄影/光影术语），不要附加解释或前后缀。`;
}

function parseIdeasJson(text) {
  const cleaned = cleanPromptOutput(text);
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(arr) && arr.length > 0) {
        return arr
          .map((item, idx) => ({
            id: `idea_${idx + 1}`,
            title: String(item?.title || `灵感 ${idx + 1}`).trim(),
            summary: String(item?.summary || item?.description || "").trim(),
            tags: Array.isArray(item?.tags) ? item.tags.map((t) => String(t)).slice(0, 5) : [],
            recommendedRatio: String(item?.recommendedRatio || item?.ratio || "auto").trim(),
          }))
          .filter((item) => item.title || item.summary);
      }
    } catch {
      // fall through to line parser
    }
  }
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*\d.)]+\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 6);
  return lines.map((line, idx) => ({
    id: `idea_${idx + 1}`,
    title: line.slice(0, 24),
    summary: line,
    tags: [],
    recommendedRatio: "auto",
  }));
}

export function createPromptAssistant({ db, storage, magpie }) {
  async function resolveChatModel(requestedModel, signal) {
    const m = String(requestedModel || "").trim();
    if (m) return m;
    const prefs = db.getPreferences();
    if (prefs.promptModel) return prefs.promptModel;
    const list = await magpie.listModels({ signal });
    if (list.chatModels.length > 0) return list.chatModels[0].id;
    throw new Error("未找到可用的对话模型，请先在 Magpie 中启用至少一个对话模型");
  }

  async function resolveVisionModel(requestedModel, signal) {
    const m = String(requestedModel || "").trim();
    if (m) return m;
    const prefs = db.getPreferences();
    if (prefs.visionModel) return prefs.visionModel;
    if (prefs.promptModel) return prefs.promptModel;
    const list = await magpie.listModels({ signal });
    const vision = list.chatModels.find((c) => c.supportsVision);
    if (vision) return vision.id;
    if (list.chatModels.length > 0) return list.chatModels[0].id;
    throw new Error("未找到可用的对话或识图模型，请先在 Magpie 中配置模型");
  }

  function createSessionRecord({ kind, title, model, prompt, inputText, meta }) {
    const now = new Date().toISOString();
    const versionId = makeId("ver");
    const session = db.savePromptSession({
      id: makeId("ps"),
      kind,
      title: String(title || "提示词会话").slice(0, 60),
      model,
      meta: meta || {},
      versions: [
        {
          id: versionId,
          label: "v1",
          prompt,
          note: kind === "image" ? "图片反推初稿" : kind === "inspiration" ? "灵感展开初稿" : "初始扩写",
          createdAt: now,
        },
      ],
      messages: [
        { role: "user", content: inputText, createdAt: now },
        { role: "assistant", content: prompt, versionId, createdAt: now },
      ],
      createdAt: now,
      updatedAt: now,
    });
    db.addPromptHistory({
      id: makeId("ph"),
      kind,
      inputText: String(inputText || "").slice(0, 500),
      outputPrompt: prompt,
      model,
      meta: { ...(meta || {}), sessionId: session.id },
      createdAt: now,
    });
    return session;
  }

  async function generateExpandedPrompt(
    { idea, style = "auto", ratio = "auto", language = "zh", model, kind = "text", titleOverride = "" },
    signal,
  ) {
    const text = String(idea || "").trim();
    if (!text) throw new Error("请先输入你的画面想法");
    const chosenModel = await resolveChatModel(model, signal);
    const styleDesc = STYLE_LABELS[style] || style;

    const system = [
      "你是专业 AI 绘画提示词工程师，擅长把简短想法扩写为画面具体、光影扎实、主体明确、构图清晰的高质量生图提示词。",
      "不要使用空泛堆砌词（如 masterpiece, best quality），重点描写主体、动作/神态、环境背景、构图景别、光线色调、材质细节与镜头质感。",
      languageInstruction(language, "generate"),
    ].join("\n");

    const user = [
      `核心想法：${text}`,
      `期望风格：${styleDesc}`,
      ratio && ratio !== "auto" ? `目标画幅比例：${ratio}` : "目标画幅比例：自由发挥",
    ].join("\n");

    const raw = await magpie.completeChat(
      {
        model: chosenModel,
        system,
        messages: [{ role: "user", content: user }],
        temperature: 0.7,
      },
      signal,
    );
    const prompt = cleanPromptOutput(raw);
    const session = createSessionRecord({
      kind,
      title: titleOverride || text.slice(0, 32),
      model: chosenModel,
      prompt,
      inputText: text,
      meta: { style, ratio, language },
    });
    return { session, prompt };
  }

  return {
    textToPrompt(params, signal) {
      return generateExpandedPrompt({ ...params, kind: "text" }, signal);
    },

    async imageToPrompt(
      { sourceType = "upload", uploadId = "", taskId = "", imageIndex = 0, focus = "", language = "zh", model },
      signal,
    ) {
      let absPath = "";
      let mime = "";
      let title = "图片反推";

      if (sourceType === "result") {
        const task = db.getTask(taskId);
        if (!task) {
          const err = new Error("指定的历史任务不存在");
          err.status = 404;
          throw err;
        }
        const res = task.results.find((r) => r.index === Number(imageIndex) && r.ok && r.relPath);
        if (!res) {
          const err = new Error("指定的历史结果图不存在");
          err.status = 404;
          throw err;
        }
        absPath = storage.resolveOutputPath(res.relPath);
        mime = res.mime;
        title = `反推：${task.prompt.slice(0, 20) || task.id}`;
      } else {
        const up = db.getUpload(uploadId);
        if (!up) {
          const err = new Error("指定的参考图不存在");
          err.status = 404;
          throw err;
        }
        absPath = storage.resolveUploadPath(up.fileName);
        mime = up.mime;
        title = `反推：${up.originalName.slice(0, 24)}`;
      }

      let stat;
      try {
        stat = fs.statSync(absPath);
      } catch {
        const err = new Error("图片文件不存在或已被清理");
        err.status = 404;
        throw err;
      }
      if (stat.size > MAX_VISION_IMAGE_BYTES) {
        throw new Error("待反推图片超过 10 MB，请先压缩后再反推");
      }

      const bytes = fs.readFileSync(absPath);
      const detectedMime = detectImageMime(bytes) || mime || "image/png";
      const dataUrl = `data:${detectedMime};base64,${bytes.toString("base64")}`;
      const chosenModel = await resolveVisionModel(model, signal);

      const system = [
        "你是专业图像视觉分析与 AI 绘画提示词还原专家。",
        "请仔细观察图片的主体、姿态、服饰/材质、场景环境、构图视角、光线氛围、色彩搭配与艺术媒介，还原成一段高精度的生图提示词。",
        languageInstruction(language, "reverse"),
      ].join("\n");

      const instruction = focus
        ? `请还原这张图的生图提示词，并特别侧重：${focus}`
        : "请精准还原这张图片的生图提示词。";

      const raw = await magpie.completeChat(
        {
          model: chosenModel,
          system,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: instruction },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
          temperature: 0.4,
        },
        signal,
      );
      const prompt = cleanPromptOutput(raw);
      const session = createSessionRecord({
        kind: "image",
        title,
        model: chosenModel,
        prompt,
        inputText: focus || title,
        meta: { sourceType, uploadId, taskId, imageIndex, language },
      });
      return { session, prompt };
    },

    async inspirationIdeas({ category = "随机", mood = "随机", style = "随机", seed = "", ratio = "auto", model }, signal) {
      const chosenModel = await resolveChatModel(model, signal);
      const system = [
        "你是富有想象力的视觉创意总监。",
        "请生成 4 个彼此截然不同、画面感极强的 AI 生图创意方向，并严格以 JSON 数组输出。",
        '每个元素格式：{"title":"简短标题","summary":"2-3句具体画面描述","tags":["标签1","标签2","标签3"],"recommendedRatio":"16:9或3:4或1:1等"}。',
        "只输出合法 JSON 数组，不要包裹其他说明文字。",
      ].join("\n");

      const user = [
        `题材分类：${category}`,
        `情绪氛围：${mood}`,
        `视觉风格：${style}`,
        ratio && ratio !== "auto" ? `偏好比例：${ratio}` : "偏好比例：自动推荐",
        seed ? `补充关键词/元素：${seed}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const raw = await magpie.completeChat(
        {
          model: chosenModel,
          system,
          messages: [{ role: "user", content: user }],
          temperature: 0.9,
        },
        signal,
      );
      return { model: chosenModel, ideas: parseIdeasJson(raw) };
    },

    expandIdea({ title, summary, style = "auto", ratio = "auto", language = "zh", model }, signal) {
      const combined = [title, summary].filter(Boolean).join(" —— ");
      if (!combined) throw new Error("灵感内容为空");
      return generateExpandedPrompt(
        {
          idea: combined,
          style,
          ratio,
          language,
          model,
          kind: "inspiration",
          titleOverride: String(title || combined).slice(0, 32),
        },
        signal,
      );
    },

    async refineSession(sessionId, { instruction, baseVersionId = "", model }, signal) {
      const session = db.getPromptSession(sessionId);
      if (!session) {
        const err = new Error("提示词会话不存在");
        err.status = 404;
        throw err;
      }
      const text = String(instruction || "").trim();
      if (!text) throw new Error("请输入修改意见");

      const chosenModel = await resolveChatModel(model || session.model, signal);
      const baseVersion =
        session.versions.find((v) => v.id === baseVersionId) ||
        session.versions[session.versions.length - 1];
      const basePrompt = baseVersion?.prompt || "";

      const system = [
        "你是专业 AI 绘画提示词精修助手。",
        "你会基于当前提示词版本，精准落实用户的修改指令，保留未要求改动的优秀细节，直接输出修订后的完整生图提示词，不要附加解释或多余前缀。",
      ].join("\n");

      const messages = [
        { role: "user", content: `当前提示词版本：\n${basePrompt}\n\n请按以下要求修改：\n${text}` },
      ];

      const raw = await magpie.completeChat(
        {
          model: chosenModel,
          system,
          messages,
          temperature: 0.6,
        },
        signal,
      );
      const prompt = cleanPromptOutput(raw);
      const now = new Date().toISOString();
      const nextNum = session.versions.length + 1;
      const versionId = makeId("ver");

      const updated = db.savePromptSession({
        ...session,
        model: chosenModel,
        versions: [
          ...session.versions,
          {
            id: versionId,
            label: `v${nextNum}`,
            prompt,
            note: text.slice(0, 40),
            createdAt: now,
          },
        ],
        messages: [
          ...session.messages,
          { role: "user", content: text, createdAt: now },
          { role: "assistant", content: prompt, versionId, createdAt: now },
        ],
      });

      db.addPromptHistory({
        id: makeId("ph"),
        kind: "refine",
        inputText: text.slice(0, 500),
        outputPrompt: prompt,
        model: chosenModel,
        meta: { sessionId: session.id, versionId },
        createdAt: now,
      });

      return { session: updated, prompt, versionId };
    },
  };
}
